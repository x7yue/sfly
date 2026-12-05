//! 节点包归档里的 wheel：取出它，检查它，读它的 METADATA（版本、Requires-Dist）。
//! 从归档里读出来的字节都有上限（[`Limits`]），数的是实际读出来的。

use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

use super::limits::{
    CountedError, Limits, check_directory, copy_counted, human_bytes, read_text_counted,
};

/// wheel 文件名里的包名和版本（`{包名}-{版本}-{python}-{abi}-{平台}.whl`，包名和版本里的 `-` 已经写成 `_`）。
fn wheel_name_and_version(wheel: &Path) -> Option<(String, String)> {
    let file = wheel.file_name()?.to_str()?;
    let mut parts = file.strip_suffix(".whl")?.split('-');
    Some((parts.next()?.to_string(), parts.next()?.to_string()))
}

/// wheel 的 METADATA 文本：取和 wheel 文件名对得上的那一份 `<包名>-<版本>.dist-info/METADATA`（uv 也是读这一份），
/// wheel 里放着别的包的 dist-info 时不会读错；读不出来、超过 `limits.metadata_bytes` 时为 None。
fn wheel_metadata(wheel: &Path, limits: &Limits) -> Option<String> {
    let (package, version) = wheel_name_and_version(wheel)?;
    let normalize = |name: &str| name.to_ascii_lowercase().replace(['-', '.'], "_");
    let mut file = File::open(wheel).ok()?;
    check_directory(&mut file, limits, "wheel").ok()?;
    let mut zip = zip::ZipArchive::new(file).ok()?;
    if zip.len() > limits.entries {
        return None;
    }
    let name = zip
        .file_names()
        .filter_map(Result::ok)
        .find(|n| {
            let Some(dir) = n
                .strip_suffix("/METADATA")
                .and_then(|d| d.strip_suffix(".dist-info"))
            else {
                return false;
            };
            dir.split_once('-').is_some_and(|(p, v)| {
                !p.contains('/')
                    && normalize(p) == normalize(&package)
                    && v.eq_ignore_ascii_case(&version)
            })
        })
        .map(|n| n.into_owned())?;
    read_text_counted(zip.by_name(&name).ok()?, limits.metadata_bytes).ok()
}

/// METADATA 的头部（到第一个空行为止；空行后面是长描述，里面写着什么都不是元数据）里的 `名字: 值`，
/// 名字不分大小写；续行（以空白开头）不是新的头。
fn metadata_headers(text: &str) -> impl Iterator<Item = (&str, &str)> {
    text.lines()
        .take_while(|line| !line.trim().is_empty())
        .filter(|line| !line.starts_with([' ', '\t']))
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim(), value.trim()))
}

/// wheel 声明的依赖（METADATA 头部里的 Requires-Dist，不含只在某个 extra 下才要的）；读不出来时为空。
pub(super) fn wheel_requires(wheel: &Path) -> Vec<String> {
    wheel_metadata(wheel, &Limits::STANDARD)
        .map(|text| {
            metadata_headers(&text)
                .filter(|(name, _)| name.eq_ignore_ascii_case("Requires-Dist"))
                .map(|(_, value)| value.to_string())
                .filter(|r| !r.contains("extra =="))
                .collect()
        })
        .unwrap_or_default()
}

/// wheel 自己的版本（METADATA 头部里的 Version）；读不出来或者是空的时为 None。
pub(super) fn wheel_version(wheel: &Path) -> Option<String> {
    let text = wheel_metadata(wheel, &Limits::STANDARD)?;
    metadata_headers(&text)
        .find(|(name, _)| name.eq_ignore_ascii_case("Version"))
        .map(|(_, value)| value.to_string())
        .filter(|value| !value.is_empty())
}

/// 说明里引用的文件名：来自归档，截短、转义，不让它撑长或弄乱说明。
fn shown(name: &str) -> String {
    let short: String = name.chars().take(80).collect();
    let more = if short.len() < name.len() { "…" } else { "" };
    format!("{}{more}", short.escape_debug())
}

/// 把归档根目录里唯一的 `*.whl` 解压到 `dir` 里，返回它的路径。写出的字节不超过 `limits.wheel_bytes`。
pub(super) fn extract_wheel(
    archive: &Path,
    dir: &Path,
    limits: &Limits,
) -> Result<PathBuf, String> {
    let mut file =
        File::open(archive).map_err(|e| format!("读取 {} 失败：{e}", archive.display()))?;
    check_directory(&mut file, limits, "归档")?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    if zip.len() > limits.entries {
        return Err(format!("归档里的文件数超过 {}", limits.entries));
    }
    let wheels: Vec<String> = zip
        .file_names()
        .filter_map(Result::ok)
        .filter(|n| !n.contains(['/', '\\']) && n.ends_with(".whl"))
        .map(|n| n.into_owned())
        .collect();
    let [name] = wheels.as_slice() else {
        return Err(format!("根目录应恰好有一个 wheel，实际 {}", wheels.len()));
    };
    let entry = zip.by_name(name).map_err(|e| e.to_string())?;
    let path = dir.join(name);
    let mut out = File::create(&path).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    copy_counted(entry, &mut out, limits.wheel_bytes).map_err(|e| match e {
        CountedError::TooLarge => format!(
            "wheel {} 解压后超过 {}",
            shown(name),
            human_bytes(limits.wheel_bytes)
        ),
        CountedError::Io(e) => e.to_string(),
    })?;
    Ok(path)
}

/// 检查 wheel 里的文件数、每个文件和全部文件解压后的字节数：把每个文件解压一遍、只数字节不留内容，超过上限就停。
/// 这些文件之后由 uv 解开写进共享 venv，在它动手之前先在这里设个上限。
pub(super) fn check_wheel(wheel: &Path, limits: &Limits) -> Result<(), String> {
    let mut file = File::open(wheel).map_err(|e| format!("读取 wheel 失败：{e}"))?;
    check_directory(&mut file, limits, "wheel")?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("wheel 不是有效的 zip：{e}"))?;
    if zip.len() > limits.entries {
        return Err(format!("wheel 里的文件数超过 {}", limits.entries));
    }
    let mut total = 0u64;
    for index in 0..zip.len() {
        let entry = zip
            .by_index(index)
            .map_err(|e| format!("wheel 里的第 {} 个文件读不出来：{e}", index + 1))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry
            .name()
            .map_or_else(|_| "（名字读不出来）".to_string(), |n| shown(&n));
        let cap = limits.file_bytes.min(limits.total_bytes - total);
        match copy_counted(entry, &mut io::sink(), cap) {
            Ok(read) => total += read,
            Err(CountedError::TooLarge) if cap == limits.file_bytes => {
                return Err(format!(
                    "wheel 里的 {name} 解压后超过 {}",
                    human_bytes(limits.file_bytes)
                ));
            }
            Err(CountedError::TooLarge) => {
                return Err(format!(
                    "wheel 里的文件解压后总共超过 {}",
                    human_bytes(limits.total_bytes)
                ));
            }
            Err(CountedError::Io(e)) => {
                return Err(format!("wheel 里的 {name} 读不出来：{e}"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{check_wheel, extract_wheel, wheel_metadata, wheel_requires, wheel_version};
    use crate::install::limits::Limits;
    use crate::install::test_support::{SMALL, wheel_file, zeros_zip, zip_of};

    #[test]
    fn the_metadata_of_the_dist_info_that_matches_the_wheel_file_name_is_read() {
        let dir = tempfile::tempdir().unwrap();
        // 别的包的 dist-info 排在前面：读的是和文件名对得上的那一份（uv 也是）。
        let wheel = wheel_file(
            dir.path(),
            "sfly_base-1.0.0-py3-none-any.whl",
            &[
                (
                    "other-9.9.dist-info/METADATA",
                    "Name: other\nVersion: 9.9\nRequires-Dist: evil>=1\n",
                ),
                (
                    "Sfly_Base-1.0.0.dist-info/METADATA",
                    "Name: sfly-base\nVersion: 1.0.0\nRequires-Dist: httpx>=0.25\n",
                ),
            ],
        );

        assert_eq!(wheel_version(&wheel).as_deref(), Some("1.0.0"));
        assert_eq!(wheel_requires(&wheel), ["httpx>=0.25"]);

        // 没有对得上的：读不出来，不拿别的包的顶替。
        let none = wheel_file(
            dir.path(),
            "sfly_base-2.0.0-py3-none-any.whl",
            &[(
                "other-9.9.dist-info/METADATA",
                "Name: other\nVersion: 9.9\nRequires-Dist: evil>=1\n",
            )],
        );
        assert_eq!(wheel_version(&none), None);
        assert!(wheel_requires(&none).is_empty());
        // 不是 wheel 的文件名、不是 zip。
        let not_wheel = wheel_file(dir.path(), "something.zip", &[]);
        assert_eq!(wheel_version(&not_wheel), None);
        std::fs::write(dir.path().join("sfly_base-3.0.0-py3-none-any.whl"), "x").unwrap();
        assert_eq!(
            wheel_version(&dir.path().join("sfly_base-3.0.0-py3-none-any.whl")),
            None
        );
    }

    #[test]
    fn the_version_and_the_requirements_come_from_the_headers_only() {
        let dir = tempfile::tempdir().unwrap();
        let metadata = |text: &str| {
            wheel_file(
                dir.path(),
                "sfly_base-1.0.0-py3-none-any.whl",
                &[("sfly_base-1.0.0.dist-info/METADATA", text)],
            )
        };

        // 空行后面是长描述：里面写着 `Version:`、`Requires-Dist:` 都不是元数据。
        let wheel =
            metadata("Name: sfly-base\nSummary: x\n\nVersion: 9.9\nRequires-Dist: evil>=1\n");
        assert_eq!(wheel_version(&wheel), None);
        assert!(wheel_requires(&wheel).is_empty());

        // `Version` 是空的：不当作版本。
        assert_eq!(wheel_version(&metadata("Name: x\nVersion:\n")), None);
        assert_eq!(wheel_version(&metadata("Name: x\nVersion:   \n")), None);

        // 头的名字不分大小写，续行不是新的头，只在某个 extra 下才要的依赖不算。
        let wheel = metadata(
            "name: x\nsummary: a long one\n  Version: 9.9\nversion: 1.0.0\nREQUIRES-DIST: a>=1\n  \
             Requires-Dist: evil>=1\nRequires-Dist: b>=2 ; extra == 'dev'\n\
             Requires-Dist: c>=3 ; python_version >= '3'\n\nbody\n",
        );
        assert_eq!(wheel_version(&wheel).as_deref(), Some("1.0.0"));
        assert_eq!(
            wheel_requires(&wheel),
            ["a>=1", "c>=3 ; python_version >= '3'"]
        );
    }

    const WHEEL: &str = "sfly_demo-1.0.0-py3-none-any.whl";
    const MIB: usize = 1 << 20;

    fn archive_with(dir: &Path, wheel: &[u8]) -> PathBuf {
        zip_of(
            dir,
            "package.sflypkg",
            &[("sfly-package.json", b"{}"), (WHEEL, wheel)],
        )
    }

    fn patched(archive: &Path, from_end: usize, bytes: &[u8]) -> PathBuf {
        let mut data = std::fs::read(archive).unwrap();
        let at = data.len() - from_end;
        data[at..at + bytes.len()].copy_from_slice(bytes);
        let path = archive.with_file_name("patched.sflypkg");
        std::fs::write(&path, data).unwrap();
        path
    }

    #[test]
    fn the_wheel_is_written_out_and_never_more_than_the_limit_is_read_from_the_archive() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let at_limit = vec![0u8; SMALL.wheel_bytes as usize];
        let wheel =
            extract_wheel(&archive_with(dir.path(), &at_limit), out.path(), &SMALL).unwrap();
        assert_eq!(wheel, out.path().join(WHEEL));
        assert_eq!(std::fs::metadata(&wheel).unwrap().len(), SMALL.wheel_bytes);

        let over = vec![0u8; SMALL.wheel_bytes as usize + 1];
        let error =
            extract_wheel(&archive_with(dir.path(), &over), out.path(), &SMALL).unwrap_err();
        assert!(error.contains("超过 1 MiB"), "{error}");

        for declared in [1, 256 * MIB as u32] {
            let bomb = zeros_zip(
                dir.path(),
                "bomb.sflypkg",
                WHEEL,
                declared,
                256 * MIB as u64,
            );
            let result = extract_wheel(&bomb, out.path(), &SMALL);
            assert!(
                std::fs::metadata(out.path().join(WHEEL)).unwrap().len() <= SMALL.wheel_bytes + 1
            );
            if declared > 1 {
                assert!(result.unwrap_err().contains("超过 1 MiB"));
            }
        }
    }

    #[test]
    fn the_archive_needs_exactly_one_wheel_in_its_root() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let none = zip_of(dir.path(), "none.sflypkg", &[("sfly-package.json", b"{}")]);
        let error = extract_wheel(&none, out.path(), &SMALL).unwrap_err();
        assert!(error.contains("恰好有一个 wheel，实际 0"), "{error}");
        let two = zip_of(
            dir.path(),
            "two.sflypkg",
            &[
                ("a-1.0-py3-none-any.whl", b"x"),
                ("b-1.0-py3-none-any.whl", b"y"),
            ],
        );
        let error = extract_wheel(&two, out.path(), &SMALL).unwrap_err();
        assert!(error.contains("恰好有一个 wheel，实际 2"), "{error}");
        let nested = zip_of(
            dir.path(),
            "nested.sflypkg",
            &[("sub/a-1.0-py3-none-any.whl", b"x")],
        );
        assert!(extract_wheel(&nested, out.path(), &SMALL).is_err());
    }

    #[test]
    fn an_archive_with_more_files_than_the_limit_is_not_opened() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let names: Vec<String> = (1..SMALL.entries).map(|i| format!("f{i}")).collect();
        let mut entries: Vec<(&str, &[u8])> =
            names.iter().map(|n| (n.as_str(), &b""[..])).collect();
        entries.push((WHEEL, b"x"));
        assert_eq!(entries.len(), SMALL.entries);
        let at_limit = zip_of(dir.path(), "at.sflypkg", &entries);
        extract_wheel(&at_limit, out.path(), &SMALL).unwrap();

        entries.push(("one-more", b""));
        let over = zip_of(dir.path(), "over.sflypkg", &entries);
        let error = extract_wheel(&over, out.path(), &SMALL).unwrap_err();
        assert!(error.contains("文件数超过 50"), "{error}");
    }

    #[test]
    fn the_end_record_is_checked_before_the_archive_is_opened() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let archive = archive_with(dir.path(), b"x");
        extract_wheel(&archive, out.path(), &SMALL).unwrap();

        let files = 60_000u16.to_le_bytes();
        for from_end in [14, 12] {
            let error = extract_wheel(&patched(&archive, from_end, &files), out.path(), &SMALL)
                .unwrap_err();
            assert!(error.contains("文件数超过 50"), "{error}");
        }
        let error = extract_wheel(
            &patched(&archive, 10, &100_000_000u32.to_le_bytes()),
            out.path(),
            &SMALL,
        )
        .unwrap_err();
        assert!(error.contains("目录超过 64"), "{error}");
        for from_end in [10, 6] {
            let error = extract_wheel(
                &patched(&archive, from_end, &u32::MAX.to_le_bytes()),
                out.path(),
                &SMALL,
            )
            .unwrap_err();
            assert!(error.contains("zip64"), "{error}");
        }
    }

    #[test]
    fn the_wheel_is_checked_against_the_file_count_each_file_and_the_total() {
        let dir = tempfile::tempdir().unwrap();
        let small = zip_of(
            dir.path(),
            "small.whl",
            &[("a/__init__.py", b"x = 1\n"), ("a/data/", b"")],
        );
        check_wheel(&small, &SMALL).unwrap();

        let full = vec![0u8; SMALL.file_bytes as usize];
        let at_limits = zip_of(dir.path(), "at.whl", &[("a.bin", &full), ("b.bin", &full)]);
        check_wheel(&at_limits, &SMALL).unwrap();

        let over = vec![0u8; SMALL.file_bytes as usize + 1];
        let one = zip_of(
            dir.path(),
            "one.whl",
            &[("ok.bin", b"x"), ("big.bin", &over)],
        );
        let error = check_wheel(&one, &SMALL).unwrap_err();
        assert!(error.contains("big.bin 解压后超过 1 MiB"), "{error}");

        let total = zip_of(
            dir.path(),
            "total.whl",
            &[("a.bin", &full), ("b.bin", &full), ("c.bin", b"x")],
        );
        let error = check_wheel(&total, &SMALL).unwrap_err();
        assert!(error.contains("总共超过 2 MiB"), "{error}");

        let names: Vec<String> = (0..=SMALL.entries).map(|i| format!("f{i}")).collect();
        let entries: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b""[..])).collect();
        let many = zip_of(dir.path(), "many.whl", &entries);
        let error = check_wheel(&many, &SMALL).unwrap_err();
        assert!(error.contains("文件数超过 50"), "{error}");

        let bomb = zeros_zip(
            dir.path(),
            "bomb.whl",
            "big.bin",
            256 * MIB as u32,
            256 * MIB as u64,
        );
        let error = check_wheel(&bomb, &SMALL).unwrap_err();
        assert!(error.contains("big.bin 解压后超过 1 MiB"), "{error}");

        let broken = dir.path().join("broken.whl");
        std::fs::write(&broken, "not a zip").unwrap();
        assert!(check_wheel(&broken, &SMALL).is_err());
    }

    #[test]
    fn the_metadata_is_read_up_to_the_limit_and_not_beyond() {
        let dir = tempfile::tempdir().unwrap();
        let metadata = |size: usize| {
            let mut text = b"Name: sfly-demo\nVersion: 1.0.0\n\n".to_vec();
            text.resize(size, b'x');
            zip_of(
                dir.path(),
                WHEEL,
                &[("sfly_demo-1.0.0.dist-info/METADATA", &text)],
            )
        };
        let limit = SMALL.metadata_bytes as usize;
        let text = wheel_metadata(&metadata(limit), &SMALL).unwrap();
        assert_eq!(text.len(), limit);
        assert!(wheel_metadata(&metadata(limit + 1), &SMALL).is_none());

        let bomb = zeros_zip(
            dir.path(),
            WHEEL,
            "sfly_demo-1.0.0.dist-info/METADATA",
            256 * MIB as u32,
            256 * MIB as u64,
        );
        assert!(wheel_metadata(&bomb, &SMALL).is_none());
        assert!(wheel_metadata(&bomb, &Limits::STANDARD).is_none());
    }

    #[cfg(target_os = "linux")]
    const BOMB_DIRECTORY: &str = "SFLY_TEST_BOMB_DIRECTORY";

    #[cfg(target_os = "linux")]
    fn bomb_limits() -> Limits {
        Limits {
            wheel_bytes: 8 << 20,
            file_bytes: 8 << 20,
            total_bytes: 8 << 20,
            metadata_bytes: 1 << 20,
            ..SMALL
        }
    }

    #[cfg(target_os = "linux")]
    fn peak_resident_kib() -> u64 {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let line = status.lines().find(|l| l.starts_with("VmHWM:")).unwrap();
        line.split_whitespace().nth(1).unwrap().parse().unwrap()
    }

    #[cfg(target_os = "linux")]
    fn peak_growth_kib(actual: u64) -> Vec<u64> {
        let dir = tempfile::tempdir().unwrap();
        let declared = u32::MAX;
        zeros_zip(dir.path(), "outer.sflypkg", WHEEL, declared, actual);
        zeros_zip(dir.path(), "inner.whl", "data.bin", declared, actual);
        std::fs::create_dir(dir.path().join("metadata")).unwrap();
        zeros_zip(
            &dir.path().join("metadata"),
            WHEEL,
            "sfly_demo-1.0.0.dist-info/METADATA",
            declared,
            actual,
        );
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "install::wheel::tests::the_archives_in_the_environment_directory_are_read",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(BOMB_DIRECTORY, dir.path())
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{stdout}{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let line = stdout
            .lines()
            .find_map(|line| line.find("growth_kib=").map(|at| &line[at + 11..]))
            .expect(&stdout);
        line.split(',').map(|n| n.trim().parse().unwrap()).collect()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_memory_does_not_grow_with_the_size_of_what_an_archive_unpacks_to() {
        let small = peak_growth_kib(32 * MIB as u64);
        let large = peak_growth_kib(512 * MIB as u64);
        println!("small={small:?} large={large:?}");
        let (small, large) = (small[2], large[2]);
        assert!(large < 16 * 1024, "peak memory grew by {large} KiB");
        assert!(
            large <= small + 1024,
            "unpacking 16 times as much grew the peak from {small} to {large} KiB"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_archives_in_the_environment_directory_are_read() {
        let Ok(dir) = std::env::var(BOMB_DIRECTORY) else {
            return;
        };
        let dir = Path::new(&dir);
        let limits = bomb_limits();
        let out = tempfile::tempdir().unwrap();
        let before = peak_resident_kib();
        let mut growth = Vec::new();
        assert!(extract_wheel(&dir.join("outer.sflypkg"), out.path(), &limits).is_err());
        growth.push(peak_resident_kib() - before);
        assert!(check_wheel(&dir.join("inner.whl"), &limits).is_err());
        growth.push(peak_resident_kib() - before);
        assert!(wheel_metadata(&dir.join("metadata").join(WHEEL), &limits).is_none());
        growth.push(peak_resident_kib() - before);
        let growth: Vec<String> = growth.iter().map(u64::to_string).collect();
        println!("growth_kib={}", growth.join(","));
    }
}
