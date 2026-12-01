//! `conflicting_requirements`：同一个包的几条要求里确实不能同时满足的那些。

#![cfg(test)]

use std::collections::BTreeMap;

use pep440_rs::{Version, VersionSpecifiers};

use super::{conflict_note, conflicting_requirements};
use crate::install::test_support::{requires, uv_output, wheel_file};

/// 一组要求里有问题的那些的位置（从小到大）。
fn indices(requirements: &[&str]) -> Vec<usize> {
    let mut found: Vec<usize> = conflicting_requirements(requirements)
        .iter()
        .map(|involved| involved.index)
        .collect();
    found.sort_unstable();
    found
}

/// 两条要求（同一个包）能不能同时满足：确定不能时为 true。
fn conflict(a: &str, b: &str) -> bool {
    !conflicting_requirements(&[&format!("x{a}"), &format!("x{b}")]).is_empty()
}

#[test]
fn requirements_that_cannot_be_met_together_conflict_and_the_others_do_not() {
    for (a, b) in [
        (">=2", "<1"),
        (">=2", "<2"),
        (">2", "<=2"),
        (">=2,<3", ">=3"),
        ("==1.0", "==2.0"),
        ("==1.0", ">=2"),
        ("==1.0", "!=1.0"),
        ("==1.0", "<1.0"),
        ("==2.0", ">2.0"),
        (">=2,<=2", "!=2"),
        ("==1.4.*", ">=2"),
        ("==1.4.*", "==1.5.*"),
        // 前缀的版本都在 `X.Y.dev0` 和 `X.(Y+1).dev0` 之间，后者不含。
        ("==1.4.*", ">=1.5.dev0"),
        ("~=1.4.2", ">=1.5.dev0"),
        // 同一个版本的几个限制合起来：不含的更严。
        (">=2,>2,<=2", ">=0"),
        // 钉死的版本不在前缀里：`1.0` 不匹配 `==1.4.*`（pep440_rs 自己的 `contains` 会说匹配，见版本表的注释）。
        ("==1.0", "==1.4.*"),
        ("~=1.4", ">=2"),
        ("~=1.4", "<1.4"),
        ("~=1.4.2", "<1.4.2"),
        ("<1", ">=1"),
        // 纪元排在一切之前。
        (">=1!1.0", "<2.0"),
        ("==1!1.0", "<2"),
        // 括号和空白的写法、包名的另一种写法。
        (">= 2", "< 1"),
    ] {
        assert!(conflict(a, b), "{a} 和 {b} 不能同时满足");
        assert!(conflict(b, a), "{b} 和 {a} 不能同时满足");
    }
    for (a, b) in [
        (">=0.25", ">=0.20"),
        (">=1", "<2"),
        (">=2", "<=2"),
        ("==1.0", ">=1.0,<2"),
        ("==1.0", "==1.0.0"),
        ("==1.0", "<1.0.post1"),
        ("==1.0", ">=1.0rc1"),
        ("==1.4.*", ">=1.4.2"),
        ("~=1.4", ">=1.4.2"),
        ("!=1.0", "!=2.0"),
        (">=1,<=3", "!=2"),
        ("<1", "<2"),
        (">1", ">2"),
        ("<=2", ">=2.0rc1"),
        (">=1!1.0", ">=2.0"),
        ("==1.4.*", "<=1.4.dev1"),
        // 同一个版本的两个下界、两个上界，含的还是含的（uv 解得出来，选 2.0）。
        (">=2,>=2.0", "<=2"),
        ("<=2,<=2.0", ">=2"),
    ] {
        assert!(!conflict(a, b), "{a} 和 {b} 可以同时满足");
        assert!(!conflict(b, a), "{b} 和 {a} 可以同时满足");
    }
}

#[test]
fn bounds_at_the_same_version_in_different_spellings_do_not_exclude_it() {
    // 同一个版本的两个下界、两个上界：含的还是含的（`2` 和 `2.0` 是同一个版本），uv 解得出来。
    assert!(!conflict(">=2,>=2.0", "<=2"));
    assert!(!conflict("<=2,<=2.0", ">=2"));
    assert!(indices(&["x>=2", "x~=2.0", "x<=2"]).is_empty());
    // 有一个不含的就不含了。
    assert!(conflict(">=2,>2.0", "<=2"));
    assert!(conflict("<=2,<2.0", ">=2"));
}

#[test]
fn a_prefix_that_cannot_be_incremented_cannot_be_judged() {
    // 前缀最后一段已经是 u64 的最大值，加不了一：判断不了，不列（原来调试构建 panic、发布构建回绕）。
    let max = u64::MAX;
    for requirement in [
        format!("=={max}.*"),
        format!("==1.{max}.*"),
        format!("~={max}.1"),
        format!("~=1.{max}.0"),
    ] {
        for other in [">=1", "<1", ">=0"] {
            assert!(!conflict(&requirement, other), "{requirement} {other}");
        }
    }
    // 差一就能加：照常判断。
    assert!(conflict(&format!("=={}.*", max - 1), "<1"));
}

#[test]
fn a_requirement_that_cannot_be_met_by_itself_is_listed_alone() {
    let found = |requirements: &[&str]| -> Vec<(usize, bool)> {
        conflicting_requirements(requirements)
            .iter()
            .map(|involved| (involved.index, involved.alone))
            .collect()
    };
    // 自己就满足不了：单独列出，不拿它去和别的配对（`x>=0`、`x>=3` 和它配对都算冲突，其实它们相容）。
    assert_eq!(found(&["x>=2,<1", "x>=0", "x>=3"]), [(0, true)]);
    // 这个包只有这一条要求时也列。
    assert_eq!(found(&["x>=2,<1"]), [(0, true)]);
    // 和真的矛盾的一对在一起：一对照常列在前面，自己就满足不了的在最后。
    assert_eq!(
        found(&["x>=2,<1", "x>=2", "x<1"]),
        [(1, false), (2, false), (0, true)]
    );

    // 说明里写明它自己就满足不了。
    let others = requires(&[
        ("sfly-a", &["sfly-dep>=2,<1"]),
        ("sfly-b", &["sfly-dep>=0"]),
    ]);
    let note = conflict_note(
        "sfly-c@1.0.0",
        &[],
        "sfly-c",
        None,
        &others,
        &uv_output("sfly-c", "1.0.0", ""),
    )
    .expect("note");
    assert!(
        note.contains("sfly-a（已安装） 要求 sfly-dep>=2,<1（这一条自己就满足不了）"),
        "{note}"
    );
    assert!(!note.contains("sfly-b"), "{note}");
}

#[test]
fn a_cut_group_still_shows_both_sides_of_a_conflict() {
    // 30 个节点包要求 httpx<1、1 个要求 httpx>=1：说明最多列 20 对，被截到的那一组，矛盾的两方都在。
    let mut others: BTreeMap<String, Vec<String>> = (0..30)
        .map(|i| (format!("sfly-u{i:02}"), vec!["httpx<1".to_string()]))
        .collect();
    others.insert("sfly-z".to_string(), vec!["httpx>=1".to_string()]);

    let note = conflict_note(
        "sfly-c@1.0.0",
        &[],
        "sfly-c",
        None,
        &others,
        &uv_output("sfly-c", "1.0.0", ""),
    )
    .expect("note");

    assert!(note.contains("sfly-z（已安装） 要求 httpx>=1"), "{note}");
    assert!(note.contains("要求 httpx<1"), "{note}");
    assert_eq!(note.lines().filter(|l| l.contains(" 要求 ")).count(), 20);
    assert!(note.contains("另有 11 对没有列出"), "{note}");
}

#[test]
fn a_group_that_does_not_fit_with_two_lines_is_left_out() {
    // 第一组 19 行，第二组 3 行：只剩 1 行的位置，第二组整组不列（只露出冲突的一方没有用），算在「另有」里。
    let mut others: BTreeMap<String, Vec<String>> = (0..18)
        .map(|i| (format!("sfly-a{i:02}"), vec!["aaa<1".to_string()]))
        .collect();
    others.insert("sfly-a18".to_string(), vec!["aaa>=1".to_string()]);
    others.insert("sfly-b0".to_string(), vec!["bbb<1".to_string()]);
    others.insert("sfly-b1".to_string(), vec!["bbb>=1".to_string()]);
    others.insert("sfly-b2".to_string(), vec!["bbb>=2".to_string()]);

    let note = conflict_note(
        "sfly-c@1.0.0",
        &[],
        "sfly-c",
        None,
        &others,
        &uv_output("sfly-c", "1.0.0", ""),
    )
    .expect("note");

    assert_eq!(note.lines().filter(|l| l.contains(" 要求 ")).count(), 19);
    assert!(note.contains("aaa："), "{note}");
    assert!(!note.contains("bbb"), "{note}");
    assert!(note.contains("另有 3 对没有列出"), "{note}");
}

#[test]
fn requirements_that_cannot_be_judged_never_conflict() {
    // `===`、`!=X.*`、带本地标签的版本、带标记的、URL 形式的、没有版本限制的、读不懂的：不参与。
    for other in [
        "===1.0",
        "!=1.0.*",
        "==1.0+local",
        ">=2 ; python_version >= '3'",
        "@ https://example.com/x-1.0-py3-none-any.whl",
        "",
        ">=not.a.version",
    ] {
        assert!(
            conflicting_requirements(&["x<1", &format!("x{other}")]).is_empty(),
            "{other}"
        );
    }
    // 一边判断不了，别的判断得了的两条照常比较。
    assert_eq!(
        indices(&["x>=2", "x<1 ; python_version >= '3'", "x<1"]),
        [0, 2]
    );
}

#[test]
fn three_requirements_that_only_conflict_together_are_all_listed() {
    // 两两都能满足（`>=2,<=2` 是 2、`!=2` 排除它的话要另一条），三条合起来就剩不下版本。
    assert_eq!(indices(&["x>=2", "x<=2", "x!=2"]), [0, 1, 2]);
    // 无辜的一条（和谁都相容的 `>=0`、`>=1`）不列：列出的是去掉哪一条都不再矛盾的那几条，不管它们在哪里。
    assert_eq!(indices(&["x>=2", "x<=2", "x!=2", "x>=0"]), [0, 1, 2]);
    assert_eq!(
        indices(&["x>=0", "x>=2", "x<=2", "x!=2", "x>=1"]),
        [1, 2, 3]
    );
    // 两两都能满足、三条也能满足：不列。
    assert!(conflicting_requirements(&["x>=1", "x<=3", "x!=2"]).is_empty());
}

/// 比较两条要求的几十种限制用的：写法各异的版本限制。
const LIMITS: [&str; 31] = [
    ">=0.25",
    ">=0.20",
    ">=2",
    "<1",
    "<2",
    "<=2",
    ">2",
    ">=2,<3",
    ">=3",
    "==1.0",
    "==2.0",
    "!=1.0",
    "==1.4.*",
    "==1.5.*",
    "~=1.4",
    "~=1.4.2",
    "<1.4.2",
    ">=1.4.2",
    "<1.0.post1",
    ">=1.0rc1",
    ">=1,<=3",
    "!=2",
    "<=2.0rc1",
    ">=2.0rc1",
    "==1!1.0",
    "<2.0",
    ">=1!1.0",
    "<=1.4.dev1",
    ">=1.5.dev0",
    ">=2,>=2.0",
    "<=2,<=2.0",
];

/// 一张版本表：各种发布段、预发布、后发布、开发版本、纪元。发布段都至少有三段：pep440_rs 的 `==X.Y.*` 和 `!=X.Y.*`
/// 对段数比前缀少的版本（`1` 对 `==1.4.*`）只比到较短的一段，会说匹配（PEP 440 和 uv 说不匹配），
/// 拿它的 `contains` 当对照时要避开这个已知的差别。
fn version_grid() -> Vec<String> {
    let mut grid = Vec::new();
    for release in [
        "0.1.0", "0.5.0", "0.9.0", "1.0.0", "1.0.0.1", "1.1.0", "1.4.0", "1.4.1", "1.4.2", "1.5.0",
        "1.9.0", "1.10.0", "2.0.0", "2.0.1", "2.5.0", "3.0.0", "3.0.1", "4.0.0", "10.0.0",
    ] {
        for suffix in ["", "a1", "rc1", ".dev1", ".post1"] {
            grid.push(format!("{release}{suffix}"));
        }
    }
    grid.extend(["1!1.0.0".to_string(), "1!2.0.0".to_string()]);
    grid
}

#[test]
fn a_conflict_is_only_reported_when_no_version_in_the_grid_meets_both() {
    // 判断的是「确定满足不了」：版本表里只要有一个版本同时满足两条，就不能说它们冲突（用库自己的 `contains` 查）。
    let grid: Vec<Version> = version_grid().iter().map(|v| v.parse().unwrap()).collect();
    let specifiers: Vec<VersionSpecifiers> = LIMITS.iter().map(|l| l.parse().unwrap()).collect();
    let mut conflicts = 0;
    for (a, first) in LIMITS.iter().enumerate() {
        for (b, second) in LIMITS.iter().enumerate().skip(a + 1) {
            if conflict(first, second) {
                conflicts += 1;
                let both = grid
                    .iter()
                    .find(|v| specifiers[a].contains(v) && specifiers[b].contains(v));
                assert_eq!(
                    both, None,
                    "{first} 和 {second} 被判断成冲突，却有版本都满足"
                );
            }
        }
    }
    // 不是什么都判断成能满足：这几十种限制两两配对，一半左右是冲突的。
    assert!(conflicts > 100, "{conflicts}");
}

#[test]
fn a_conflict_that_is_reported_is_a_conflict_for_uv_too() {
    // 对照真的 uv：版本表里每个版本做一个 wheel（find-links 目录），两条要求交给 `uv pip compile`；
    // 我们判断成冲突的，uv 必须也解不出来（uv 因为别的原因解不出来而我们判断成能满足的，是少列，不算错）。
    let dir = tempfile::tempdir().unwrap();
    let links = dir.path().join("links");
    std::fs::create_dir(&links).unwrap();
    for version in version_grid() {
        let info = format!("sfly_dep-{version}.dist-info");
        wheel_file(
            &links,
            &format!("sfly_dep-{version}-py3-none-any.whl"),
            &[
                ("sfly_dep/__init__.py", ""),
                (
                    &format!("{info}/METADATA"),
                    &format!("Metadata-Version: 2.1\nName: sfly-dep\nVersion: {version}\n"),
                ),
                (
                    &format!("{info}/WHEEL"),
                    "Wheel-Version: 1.0\nGenerator: t\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
                ),
                (&format!("{info}/RECORD"), ""),
            ],
        );
    }
    let uv_solves = |name: &str, a: &str, b: &str| -> bool {
        let requirements = dir.path().join(format!("{name}.in"));
        std::fs::write(&requirements, format!("sfly-dep{a}\nsfly-dep{b}\n")).unwrap();
        // 不联网、不下载 Python：`--offline`，`UV_PYTHON_DOWNLOADS=never`（机器上没有哪一版就用有的那一版，不钉死版本）。
        std::process::Command::new("uv")
            .args(["pip", "compile", "--offline", "--no-index", "--find-links"])
            .arg(&links)
            .args(["--no-header", "--no-cache", "-q"])
            .arg(&requirements)
            .env("UV_PYTHON_DOWNLOADS", "never")
            .output()
            .unwrap_or_else(|error| {
                panic!("这条单测拿真的 uv 对照，需要 uv 在 PATH 上（https://docs.astral.sh/uv/）：{error}")
            })
            .status
            .success()
    };
    let mut reported: Vec<(usize, &str, &str)> = Vec::new();
    for (a, first) in LIMITS.iter().enumerate() {
        for second in &LIMITS[a + 1..] {
            if conflict(first, second) {
                reported.push((reported.len(), first, second));
            }
        }
    }
    // 几个线程并行：每次调用要读一百多个 wheel 的元数据。
    let wrong: Vec<(&str, &str)> = std::thread::scope(|scope| {
        let handles: Vec<_> = reported
            .chunks(reported.len().div_ceil(6))
            .map(|chunk| {
                let uv_solves = &uv_solves;
                scope.spawn(move || {
                    chunk
                        .iter()
                        .filter(|(i, a, b)| uv_solves(&format!("pair-{i}"), a, b))
                        .map(|(_, a, b)| (*a, *b))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });
    eprintln!(
        "uv 对照：{} 对要求里 {} 对判断成冲突，uv 都解不出来（错的 {} 对）",
        LIMITS.len() * (LIMITS.len() - 1) / 2,
        reported.len(),
        wrong.len()
    );
    assert_eq!(wrong, [], "判断成冲突、uv 却解得出来");
    // 对照：uv 解得出来的、我们也说能满足的两条（这张表是通的，不是 uv 什么都解不出来）。
    assert!(uv_solves("sanity-compatible", ">=0.25", ">=0.20"));
    assert!(!uv_solves("sanity-conflict", ">=2", "<1"));
}

#[test]
fn requirements_on_other_packages_are_listed_only_when_they_cannot_be_met_together() {
    // 彼此相容的要求（`>=0.25` 和 `>=0.20`）不是冲突：失败是别的原因（这里 uv 的话里没有 httpx）。
    let others = requires(&[
        ("sfly-a", &["httpx>=0.25", "sfly-std<0.4"]),
        ("sfly-b", &["httpx>=0.20", "sfly-std>=0.4"]),
        ("sfly-c", &["rich~=13.1", "rich>=13", "rich<14"]),
    ]);
    let note = conflict_note(
        "sfly-c@1.0.0",
        &["httpx>=0.25".to_string()],
        "sfly-c",
        None,
        &others,
        &uv_output("sfly-c", "1.0.0", ""),
    )
    .expect("note");
    // 只有真正矛盾的 sfly-std 那一组。
    assert!(note.contains("sfly-std："), "{note}");
    assert!(
        note.contains("sfly-a（已安装） 要求 sfly-std<0.4"),
        "{note}"
    );
    assert!(
        note.contains("sfly-b（已安装） 要求 sfly-std>=0.4"),
        "{note}"
    );
    assert!(!note.contains("httpx") && !note.contains("rich"), "{note}");

    // 只有相容的要求时没有可列的：不写说明，也不写「怎么办」。
    let compatible = requires(&[
        ("sfly-a", &["httpx>=0.25"]),
        ("sfly-b", &["httpx>=0.20"]),
        ("sfly-c", &["httpx<1", "httpx!=0.9"]),
    ]);
    assert_eq!(
        conflict_note(
            "sfly-d@1.0.0",
            &["httpx>=0.22".to_string()],
            "sfly-d",
            None,
            &compatible,
            &uv_output("sfly-d", "1.0.0", "")
        ),
        None
    );
}

#[test]
fn requirements_that_cannot_be_judged_are_not_listed_in_the_groups_of_other_packages() {
    // 带标记的、URL 形式的、`===`、`!=X.*`、读不懂的写法：不参与；剩下判断得了的一条只有自己，没有冲突。
    let others = requires(&[
        ("sfly-a", &["sfly-dep>=2"]),
        ("sfly-b", &["sfly-dep<1 ; python_version >= '3'"]),
        (
            "sfly-c",
            &["sfly-dep @ https://example.com/sfly_dep-0.5-py3-none-any.whl"],
        ),
        ("sfly-d", &["sfly-dep===0.5"]),
        ("sfly-e", &["sfly-dep!=2.*"]),
        ("sfly-f", &["sfly-dep (not a requirement"]),
    ]);
    assert_eq!(
        conflict_note(
            "sfly-g@1.0.0",
            &[],
            "sfly-g",
            None,
            &others,
            &uv_output("sfly-g", "1.0.0", "")
        ),
        None
    );
}
