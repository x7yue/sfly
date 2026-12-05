//! 节点包归档的解压上限。
//!
//! 归档来自节点包的发布者，里面的大小、文件数都是它自己写的：条目头里自报的大小不作数，这里数的是实际读出来的字节，
//! 超过上限就停下，不会按自报的大小先分配内存或磁盘。读 zip 之前先看结束记录里自报的文件数和目录大小
//! （[`check_directory`]）：`zip` 打开归档时按它们建整张文件表。

use std::io::{self, Read, Seek, SeekFrom, Write};

/// 上限。上限留了余量：样例包、测试包、标准包的实测值比它小几个数量级。
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// 下载下来的整个归档（压缩后的字节数）。控制面接收归档的上限也是它。
    pub archive_bytes: u64,
    /// 一个 zip 里的文件数，外层归档和 wheel 各自算。
    pub entries: usize,
    /// 一个 zip 的中央目录占的字节数。
    pub directory_bytes: u64,
    /// 从外层归档里取出的 wheel，解压后的字节数。
    pub wheel_bytes: u64,
    /// wheel 里一个文件解压后的字节数。
    pub file_bytes: u64,
    /// wheel 里所有文件解压后的字节数之和。
    pub total_bytes: u64,
    /// wheel 的 METADATA 解压后的字节数。
    pub metadata_bytes: u64,
}

const MIB: u64 = 1 << 20;

impl Limits {
    pub const STANDARD: Limits = Limits {
        archive_bytes: 512 * MIB,
        entries: 20_000,
        directory_bytes: 16 * MIB,
        wheel_bytes: 512 * MIB,
        file_bytes: 1024 * MIB,
        total_bytes: 2048 * MIB,
        metadata_bytes: 8 * MIB,
    };
}

/// 字节数写成说明里的样子：整 GiB、整 MiB、整 KiB 写成 `2 GiB`、`512 MiB`、`64 KiB`。
pub(super) fn human_bytes(bytes: u64) -> String {
    for (unit, name) in [(1 << 30, "GiB"), (1 << 20, "MiB"), (1 << 10, "KiB")] {
        if bytes != 0 && bytes.is_multiple_of(unit) {
            return format!("{} {name}", bytes / unit);
        }
    }
    format!("{bytes} 字节")
}

#[derive(Debug)]
pub(super) enum CountedError {
    /// 读出的字节数超过了上限。
    TooLarge,
    Io(io::Error),
}

/// 把 `reader` 读完写进 `sink`，数读出来的字节：超过 `limit` 就停（最多多读一个字节），返回 [`CountedError::TooLarge`]。
pub(super) fn copy_counted(
    reader: impl Read,
    sink: &mut impl Write,
    limit: u64,
) -> Result<u64, CountedError> {
    let mut limited = reader.take(limit.saturating_add(1));
    let copied = io::copy(&mut limited, sink).map_err(CountedError::Io)?;
    if copied > limit {
        Err(CountedError::TooLarge)
    } else {
        Ok(copied)
    }
}

/// 读成文本，最多 `limit` 个字节。
pub(super) fn read_text_counted(reader: impl Read, limit: u64) -> Result<String, CountedError> {
    let mut bytes = Vec::new();
    copy_counted(reader, &mut bytes, limit)?;
    String::from_utf8(bytes)
        .map_err(|e| CountedError::Io(io::Error::new(io::ErrorKind::InvalidData, e)))
}

const END_SIGNATURE: [u8; 4] = *b"PK\x05\x06";
const END_RECORD: usize = 22;
const MAX_COMMENT: u64 = 65_535;

/// 打开 zip 之前先看结束记录：自报的文件数、目录大小超过上限，或者用了 zip64 的扩展，就不打开。
/// 结束记录后面最多跟 64 KiB 的注释，在这一段里出现的每一个结束记录的标记都看（`zip` 在这一段里找，找不到合适的会换前一个）。
pub(super) fn check_directory(
    reader: &mut (impl Read + Seek),
    limits: &Limits,
    what: &str,
) -> Result<(), String> {
    let read_error = |e: io::Error| format!("读取{what}失败：{e}");
    let length = reader.seek(SeekFrom::End(0)).map_err(read_error)?;
    let window = length.min(END_RECORD as u64 + MAX_COMMENT);
    reader
        .seek(SeekFrom::Start(length - window))
        .map_err(read_error)?;
    let mut tail = vec![0; window as usize];
    reader.read_exact(&mut tail).map_err(read_error)?;
    reader.rewind().map_err(read_error)?;
    let Some(last) = tail.len().checked_sub(END_RECORD) else {
        return Ok(());
    };
    for at in (0..=last).rev() {
        if tail[at..at + 4] != END_SIGNATURE {
            continue;
        }
        let record = &tail[at..at + END_RECORD];
        let u16_at = |i: usize| usize::from(u16::from_le_bytes([record[i], record[i + 1]]));
        let u32_at = |i: usize| {
            u64::from(u32::from_le_bytes([
                record[i],
                record[i + 1],
                record[i + 2],
                record[i + 3],
            ]))
        };
        if u32_at(12) == u64::from(u32::MAX) || u32_at(16) == u64::from(u32::MAX) {
            return Err(format!("{what}用了 zip64 的扩展，不支持"));
        }
        if u16_at(8).max(u16_at(10)) > limits.entries {
            return Err(format!("{what}里的文件数超过 {}", limits.entries));
        }
        if u32_at(12) > limits.directory_bytes {
            return Err(format!(
                "{what}的目录超过 {}",
                human_bytes(limits.directory_bytes)
            ));
        }
    }
    Ok(())
}
