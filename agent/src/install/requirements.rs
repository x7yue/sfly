//! 依赖要求（PEP 508）的包名和版本限制，包名按 PEP 503 规范化。

use std::str::FromStr as _;

use pep440_rs::VersionSpecifiers;

/// 包名按 PEP 503 规范化：小写，连续的 `-`、`_`、`.` 合成一个 `-`。
pub(super) fn canonical_name(name: &str) -> String {
    let mut canonical = String::with_capacity(name.len());
    let mut separator = false;
    for c in name.chars() {
        if matches!(c, '-' | '_' | '.') {
            separator = true;
            continue;
        }
        if separator && !canonical.is_empty() {
            canonical.push('-');
        }
        separator = false;
        canonical.push(c.to_ascii_lowercase());
    }
    canonical
}

/// 一条要求（PEP 508）里的包名（规范化之后）和版本限制：`名字`、可选的 `[extras]`、版本限制（可以写在括号里，
/// 多个限制用逗号隔开）。带环境标记的（`; python_version < "3.12"`）、URL 形式的（`名字 @ 地址`）、没有版本限制的、
/// 拆不出来的、限制读不懂的、限制里有 `===` 或 `!=…*` 的（见下面）返回 None：这些判断不了，当作不适用。带标记和 URL 的写法在名字后面跟的不是版本限制，
/// 下面读版本限制时读不懂，自然是 None。
pub(super) fn version_requirement(text: &str) -> Option<(String, VersionSpecifiers)> {
    let text = text.trim();
    let name_end = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
        .unwrap_or(text.len());
    let name = &text[..name_end];
    if !name.starts_with(|c: char| c.is_ascii_alphanumeric()) {
        return None;
    }
    let mut rest = text[name_end..].trim_start();
    if let Some(after) = rest.strip_prefix('[') {
        rest = after.split_once(']')?.1.trim_start();
    }
    let specifiers = match rest.strip_prefix('(') {
        Some(inner) => inner.strip_suffix(')')?.trim(),
        None => rest,
    };
    if specifiers.is_empty() {
        return None;
    }
    // `===`（任意相等）和 `!=X.*`（通配的不等）：pep440_rs 的判断和 uv 的不一样（`===` 它按字符串比，uv 按版本比；
    // `!=X.*` 的前缀比版本的段数多时它只比到较短的那一段），会列出 uv 并不认为冲突的一对。判断不一致时宁可不列，
    // 当作不适用。`==X.*` 方向相反，只会少列，不动。
    if specifiers
        .split(',')
        .map(str::trim)
        .any(|limit| limit.starts_with("===") || (limit.starts_with("!=") && limit.contains('*')))
    {
        return None;
    }
    Some((
        canonical_name(name),
        VersionSpecifiers::from_str(specifiers).ok()?,
    ))
}

/// 要求（PEP 508）里的包名，按 PEP 503 规范化：到第一个版本比较符、`[`、`;`、`@`、括号或空白为止。
pub(super) fn requirement_name(requirement: &str) -> String {
    let end = requirement
        .find(|c: char| {
            matches!(c, '<' | '>' | '=' | '!' | '~' | '[' | ';' | '@' | '(') || c.is_whitespace()
        })
        .unwrap_or(requirement.len());
    canonical_name(&requirement[..end])
}

/// 包名按 PEP 503 规范化后比较。
pub(super) fn same_name(a: &str, b: &str) -> bool {
    canonical_name(a) == canonical_name(b)
}

#[cfg(test)]
mod tests {
    use super::{canonical_name, requirement_name, version_requirement};

    #[test]
    fn requirement_names_are_normalized() {
        for (requirement, name) in [
            ("sfly-std>=0.4", "sfly-std"),
            ("Sfly_Std==0.4.0", "sfly-std"),
            ("httpx[http2]>=0.25 ; python_version >= '3.10'", "httpx"),
            ("psutil", "psutil"),
            ("pkg @ https://example.com/pkg.whl", "pkg"),
            // 连续的分隔符合成一个。
            ("sfly__base>=2", "sfly-base"),
            ("Sfly_-.Base>=2", "sfly-base"),
        ] {
            assert_eq!(requirement_name(requirement), name, "{requirement}");
        }
    }

    #[test]
    fn a_requirement_line_is_split_into_the_name_and_the_version_limits() {
        let specifiers = |text: &str| version_requirement(text).map(|(n, s)| (n, s.to_string()));
        let some = |name: &str, spec: &str| Some((name.to_string(), spec.to_string()));
        // 名字规范化：大小写、`-` `_` `.`、连续的分隔符。
        assert_eq!(specifiers("sfly-base>=2"), some("sfly-base", ">=2"));
        assert_eq!(specifiers("Sfly_Base>=2"), some("sfly-base", ">=2"));
        assert_eq!(specifiers("sfly.base==1.0"), some("sfly-base", "==1.0"));
        assert_eq!(specifiers("Sfly__-.Base>=2"), some("sfly-base", ">=2"));
        // 空白和括号。
        assert_eq!(specifiers("  sfly-base  >= 2  "), some("sfly-base", ">=2"));
        assert_eq!(specifiers("sfly-base (>=2)"), some("sfly-base", ">=2"));
        assert_eq!(specifiers("sfly-base(>=2)"), some("sfly-base", ">=2"));
        assert_eq!(specifiers("sfly-base ( >=2 )"), some("sfly-base", ">=2"));
        // 方括号（extras）。
        assert_eq!(specifiers("httpx[http2]>=0.25"), some("httpx", ">=0.25"));
        assert_eq!(
            specifiers("httpx [http2, brotli] (>=0.25)"),
            some("httpx", ">=0.25")
        );
        // 多个限制用逗号隔开（读出来的次序不要紧：只用来判断满不满足）。
        let (_, many) = version_requirement("sfly-base>=1.0, <2").expect("split");
        assert!(many.contains(&"1.5".parse().unwrap()));
        assert!(!many.contains(&"2.0".parse().unwrap()));
        assert!(!many.contains(&"0.9".parse().unwrap()));
        // 各种运算符。
        for spec in [
            "~=1.4",
            "==1.4.*",
            "!=1.4.1",
            "<=2",
            "<2",
            ">1",
            ">=1,!=1.4.1",
        ] {
            assert!(
                version_requirement(&format!("sfly-base{spec}")).is_some(),
                "{spec}"
            );
        }
        // 当作不适用的：带环境标记、URL、没有版本限制、拆不出来、限制读不懂。
        for text in [
            "sfly-base>=2 ; python_version < '3.9'",
            "sfly-base>=2;sys_platform=='linux'",
            "sfly-base @ https://example.com/sfly_base-1.0-py3-none-any.whl",
            "sfly-base@https://example.com/sfly_base-1.0-py3-none-any.whl",
            "sfly-base",
            "sfly-base[extra]",
            "sfly-base ()",
            "",
            "   ",
            ">=2",
            "-sfly-base>=2",
            "this is not a requirement",
            "sfly-base>=",
            "sfly-base>=not.a.version",
            // uv 和库判断不一样的两种写法：`===`、`!=X.*`（任何一个限制是就算）。
            "sfly-base===1.0",
            "sfly-base === 1.0",
            "sfly-base (===1.0)",
            "sfly-base>=1,===1.2",
            "sfly-base!=1.0.1.*",
            "sfly-base != 1.0.*",
            "sfly-base>=1,!=1.5.*",
            "sfly-base[extra>=2",
            "sfly-base (>=2",
        ] {
            assert_eq!(specifiers(text), None, "{text:?}");
        }
    }

    #[test]
    fn package_names_are_compared_after_pep_503_normalization() {
        for (name, canonical) in [
            ("sfly-base", "sfly-base"),
            ("Sfly_Base", "sfly-base"),
            ("SFLY.BASE", "sfly-base"),
            ("sfly--base", "sfly-base"),
            ("sfly_-.base", "sfly-base"),
            ("Friendly-Bard", "friendly-bard"),
        ] {
            assert_eq!(canonical_name(name), canonical, "{name}");
        }
    }
}
