//! 几个子模块的测试共用的辅助。

#![cfg(test)]

use std::collections::BTreeMap;
use std::path::PathBuf;

pub(super) fn requires(items: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
    items
        .iter()
        .map(|(name, list)| {
            (
                name.to_string(),
                list.iter().map(|r| r.to_string()).collect(),
            )
        })
        .collect()
}

pub(super) const NO_SOLUTION: &str = "× No solution found when resolving dependencies:";

/// 真实路径上交给 `conflict_note` 的输出：第一行是 Agent 自己写的命令行，里面带着正在装的包的名字
/// （`requirements.txt` 的目录名是「包名-版本-进程号」，开发版本还有 `--reinstall-package 包名`）。
pub(super) fn uv_output(package: &str, version: &str, words: &str) -> String {
    format!(
        "$ env -u VIRTUAL_ENV \"uv\" \"pip\" \"install\" \"--no-progress\" \"--python\" \"venv/bin/python\" \
         \"-r\" \"scratch/{package}-{version}-4242/requirements.txt\"\n{NO_SOLUTION}\n{words}\n"
    )
}

/// 在 `dir` 里写一个 wheel（zip），`entries` 是（zip 里的路径，内容）。
pub(super) fn wheel_file(
    dir: &std::path::Path,
    filename: &str,
    entries: &[(&str, &str)],
) -> PathBuf {
    use std::io::Write as _;
    let path = dir.join(filename);
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    for (name, content) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
    path
}

use super::limits::Limits;

pub(super) const SMALL: Limits = Limits {
    archive_bytes: 1 << 20,
    entries: 50,
    directory_bytes: 64 << 10,
    wheel_bytes: 1 << 20,
    file_bytes: 1 << 20,
    total_bytes: 2 << 20,
    metadata_bytes: 64 << 10,
};

/// 在 `dir` 里写一个 zip，`entries` 是（zip 里的路径，内容），内容按 deflate 压缩。
pub(super) fn zip_of(dir: &std::path::Path, filename: &str, entries: &[(&str, &[u8])]) -> PathBuf {
    use std::io::Write as _;
    let path = dir.join(filename);
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, content) in entries {
        zip.start_file(*name, options).unwrap();
        zip.write_all(content).unwrap();
    }
    zip.finish().unwrap();
    path
}

struct Bits {
    bytes: Vec<u8>,
    pending: u64,
    count: u32,
}

impl Bits {
    fn put(&mut self, value: u64, width: u32) {
        self.pending |= value << self.count;
        self.count += width;
        while self.count >= 8 {
            self.bytes.push(self.pending as u8);
            self.pending >>= 8;
            self.count -= 8;
        }
    }

    fn code(&mut self, code: u64, width: u32) {
        self.put(code.reverse_bits() >> (64 - width), width);
    }
}

pub(super) fn deflated_zeros(length: u64) -> Vec<u8> {
    let mut bits = Bits {
        bytes: Vec::new(),
        pending: 0,
        count: 0,
    };
    bits.put(1, 1);
    bits.put(1, 2);
    let mut left = length;
    if left > 0 {
        bits.code(0x30, 8);
        left -= 1;
    }
    while left >= 258 {
        bits.code(0xC5, 8);
        bits.code(0, 5);
        left -= 258;
    }
    for _ in 0..left {
        bits.code(0x30, 8);
    }
    bits.code(0, 7);
    bits.put(0, 7);
    bits.bytes
}

pub(super) struct RawEntry<'a> {
    pub name: &'a str,
    pub method: u16,
    pub crc: u32,
    pub uncompressed: u32,
    pub data: &'a [u8],
}

pub(super) fn raw_zip(dir: &std::path::Path, filename: &str, entries: &[RawEntry]) -> PathBuf {
    let mut out = Vec::new();
    let mut directory = Vec::new();
    for entry in entries {
        let offset = out.len() as u32;
        let name = entry.name.as_bytes();
        let size = entry.data.len() as u32;
        let shared = |buffer: &mut Vec<u8>| {
            buffer.extend_from_slice(&entry.method.to_le_bytes());
            buffer.extend_from_slice(&0u16.to_le_bytes());
            buffer.extend_from_slice(&0x21u16.to_le_bytes());
            buffer.extend_from_slice(&entry.crc.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&entry.uncompressed.to_le_bytes());
            buffer.extend_from_slice(&(name.len() as u16).to_le_bytes());
            buffer.extend_from_slice(&0u16.to_le_bytes());
        };
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        shared(&mut out);
        out.extend_from_slice(name);
        out.extend_from_slice(entry.data);
        directory.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        directory.extend_from_slice(&20u16.to_le_bytes());
        directory.extend_from_slice(&20u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        shared(&mut directory);
        directory.extend_from_slice(&[0; 10]);
        directory.extend_from_slice(&offset.to_le_bytes());
        directory.extend_from_slice(name);
    }
    let start = out.len() as u32;
    out.extend_from_slice(&directory);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(directory.len() as u32).to_le_bytes());
    out.extend_from_slice(&start.to_le_bytes());
    out.extend_from_slice(&[0; 2]);
    let path = dir.join(filename);
    std::fs::write(&path, out).unwrap();
    path
}

pub(super) fn zeros_zip(
    dir: &std::path::Path,
    filename: &str,
    name: &str,
    declared: u32,
    actual: u64,
) -> PathBuf {
    raw_zip(
        dir,
        filename,
        &[RawEntry {
            name,
            method: 8,
            crc: 0,
            uncompressed: declared,
            data: &deflated_zeros(actual),
        }],
    )
}
