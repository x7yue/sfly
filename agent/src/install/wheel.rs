//! 节点包归档里的 wheel：取出它，读它的 METADATA（版本、Requires-Dist）。

use std::io::Read as _;
use std::path::Path;

/// wheel 文件名里的包名和版本（`{包名}-{版本}-{python}-{abi}-{平台}.whl`，包名和版本里的 `-` 已经写成 `_`）。
fn wheel_name_and_version(wheel: &Path) -> Option<(String, String)> {
    let file = wheel.file_name()?.to_str()?;
    let mut parts = file.strip_suffix(".whl")?.split('-');
    Some((parts.next()?.to_string(), parts.next()?.to_string()))
}

/// wheel 的 METADATA 文本：取和 wheel 文件名对得上的那一份 `<包名>-<版本>.dist-info/METADATA`（uv 也是读这一份），
/// wheel 里放着别的包的 dist-info 时不会读错；读不出来时为 None。
fn wheel_metadata(wheel: &Path) -> Option<String> {
    let (package, version) = wheel_name_and_version(wheel)?;
    let normalize = |name: &str| name.to_ascii_lowercase().replace(['-', '.'], "_");
    let file = std::fs::File::open(wheel).ok()?;
    let mut zip = zip::ZipArchive::new(file).ok()?;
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
    let mut text = String::new();
    zip.by_name(&name)
        .and_then(|mut f| f.read_to_string(&mut text).map_err(Into::into))
        .ok()?;
    Some(text)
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
    wheel_metadata(wheel)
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
    let text = wheel_metadata(wheel)?;
    metadata_headers(&text)
        .find(|(name, _)| name.eq_ignore_ascii_case("Version"))
        .map(|(_, value)| value.to_string())
        .filter(|value| !value.is_empty())
}

/// 归档根目录里唯一的 `*.whl`。
pub(super) fn extract_wheel(archive: Vec<u8>) -> Result<(String, Vec<u8>), String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive)).map_err(|e| e.to_string())?;
    let wheels: Vec<String> = zip
        .file_names()
        .filter_map(Result::ok)
        .filter(|n| !n.contains(['/', '\\']) && n.ends_with(".whl"))
        .map(|n| n.into_owned())
        .collect();
    let [name] = wheels.as_slice() else {
        return Err(format!("根目录应恰好有一个 wheel，实际 {}", wheels.len()));
    };
    let mut file = zip.by_name(name).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok((name.clone(), bytes))
}

#[cfg(test)]
mod tests {
    use super::{wheel_requires, wheel_version};
    use crate::install::test_support::wheel_file;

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
}
