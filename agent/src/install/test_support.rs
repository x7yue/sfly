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
