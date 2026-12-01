//! `conflict_note`：说明里列哪些包、哪几对要求。

#![cfg(test)]

use std::collections::BTreeMap;

use super::conflict_note;
use crate::install::test_support::{NO_SOLUTION, requires, uv_output};

#[test]
fn the_note_names_both_packages_and_what_each_requires() {
    let others = requires(&[
        ("sfly-a", &["sfly-std<0.4", "httpx>=0.25"]),
        ("sfly-b", &["httpx>=0.25"]),
    ]);
    let note = conflict_note(
        "sfly-c@1.0.0",
        &["sfly-std>=0.4".to_string(), "httpx>=0.25".to_string()],
        "sfly-c",
        None,
        &others,
        NO_SOLUTION,
    )
    .expect("note");
    assert!(note.contains("sfly-std："), "{note}");
    assert!(
        note.contains("sfly-c@1.0.0（正在装） 要求 sfly-std>=0.4"),
        "{note}"
    );
    assert!(
        note.contains("sfly-a（已安装） 要求 sfly-std<0.4"),
        "{note}"
    );
    // 大家要求相同的包（httpx>=0.25）不是冲突，不写。
    assert!(!note.contains("httpx"), "{note}");
    assert!(!note.contains("unsafe-best-match"), "{note}");
}

#[test]
fn the_note_is_only_for_resolution_failures_with_a_real_difference() {
    let others = requires(&[("sfly-a", &["sfly-std<0.4"])]);
    let new = ["sfly-std>=0.4".to_string()];
    // 失败不是依赖解析造成的（例如下载失败）。
    assert_eq!(
        conflict_note(
            "sfly-c@1",
            &new,
            "sfly-c",
            None,
            &others,
            "error: failed to download"
        ),
        None
    );
    // 要求一样，没有可写的。
    assert_eq!(
        conflict_note(
            "sfly-c@1",
            &["sfly-std<0.4".to_string()],
            "sfly-c",
            None,
            &others,
            NO_SOLUTION
        ),
        None
    );
    // 这个包自己的旧版本的依赖不算：它就要被换掉。
    assert_eq!(
        conflict_note(
            "sfly-a@2",
            &["sfly-std>=0.4".to_string()],
            "sfly-a",
            None,
            &others,
            NO_SOLUTION
        ),
        None
    );
}

#[test]
fn the_note_warns_against_the_unsafe_best_match_hint_that_uv_prints() {
    let others = requires(&[("sfly-a", &["sfly-std<0.4"])]);
    let output = format!("{NO_SOLUTION}\nhint: use `--index-strategy unsafe-best-match`");
    let note = conflict_note(
        "sfly-c@1",
        &["sfly-std>=0.4".to_string()],
        "sfly-c",
        None,
        &others,
        &output,
    )
    .expect("note");
    assert!(note.contains("不要照 uv 的提示"), "{note}");
}

#[test]
fn the_package_being_installed_counts_as_a_requirement_on_itself_when_it_is_excluded() {
    // 锁定 sfly-std 0.3.0 的场景要装 0.3.0，共享环境里另一个节点包依赖 sfly-std>=0.4：冲突的就是
    // 「正在装的这一版」和那个节点包的要求，不写出来的话 sfly-std 只剩一条要求，用户看不出是谁要的（#637、#653）。
    let others = requires(&[("sfly-user", &["sfly-std>=0.4", "httpx>=0.25"])]);
    let output = uv_output(
        "sfly-std",
        "0.3.0",
        "  ╰─▶ Because only sfly-std<0.4 is available and you require sfly-std>=0.4, \
         we can conclude that your requirements are unsatisfiable.",
    );

    let note = conflict_note(
        "sfly-std@0.3.0",
        &["httpx>=0.25".to_string()],
        "sfly-std",
        Some("0.3.0"),
        &others,
        &output,
    )
    .expect("note");

    assert!(note.contains("sfly-std："), "{note}");
    assert!(
        note.contains("sfly-std@0.3.0（正在装） 要求 sfly-std==0.3.0"),
        "{note}"
    );
    assert!(
        note.contains("sfly-user（已安装） 要求 sfly-std>=0.4"),
        "{note}"
    );
    assert!(note.contains("怎么办"), "{note}");
    // 要求相同的包（httpx>=0.25）不是冲突，不写。
    assert!(!note.contains("httpx"), "{note}");
}

#[test]
fn a_version_that_satisfies_every_requirement_on_it_is_not_paired_whatever_the_output_says() {
    // 另一个节点包要求 sfly-std>=0.4、正在装的恰好是 0.4.0：它们不冲突。失败是别的原因造成的：不写。
    // 交给说明的输出第一行是命令行，里面总有这个包的名字；uv 的原话里也可以写到它（它自己的依赖卷进失败时），
    // 所以判断不看输出的文字。
    let others = requires(&[("sfly-user", &["sfly-std>=0.4"])]);
    for words in [
        "  ╰─▶ Because httpx>=0.30 is unavailable ...",
        "  ╰─▶ Because sfly-missing was not found in the package registry and sfly-std==0.4.0 \
         depends on sfly-missing>=1, we can conclude that you require sfly-std>=0.4 is unsatisfiable.",
    ] {
        let output = uv_output("sfly-std", "0.4.0", words);

        assert_eq!(
            conflict_note(
                "sfly-std@0.4.0",
                &[],
                "sfly-std",
                Some("0.4.0"),
                &others,
                &output
            ),
            None,
            "{output}"
        );
    }
}

#[test]
fn only_the_requirements_that_exclude_the_version_are_listed() {
    // 被 >=2、>=3 挡住，>=0.5 不挡：不列。
    let others = requires(&[
        ("sfly-u1", &["sfly-base>=2"]),
        ("sfly-u2", &["sfly-base>=3"]),
        ("sfly-u3", &["sfly-base>=0.5"]),
        ("sfly-u4", &["sfly-base"]),
        ("sfly-u5", &["sfly-base!=1.0.1"]),
    ]);
    let output = uv_output("sfly-base", "1.0.0", "");

    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &others,
        &output,
    )
    .expect("note");

    assert!(
        note.contains("sfly-base@1.0.0（正在装） 要求 sfly-base==1.0.0"),
        "{note}"
    );
    assert!(
        note.contains("sfly-u1（已安装） 要求 sfly-base>=2"),
        "{note}"
    );
    assert!(
        note.contains("sfly-u2（已安装） 要求 sfly-base>=3"),
        "{note}"
    );
    for fine in ["sfly-u3", "sfly-u4", "sfly-u5"] {
        assert!(!note.contains(fine), "{note}");
    }
}

#[test]
fn the_package_name_is_compared_after_normalization() {
    // 要装的包的名字不一定是规范化之后的写法，别的节点包的要求里写的可能是另一种写法：照样认得出是同一个包。
    let others = requires(&[
        ("sfly-user", &["sfly-base>=2"]),
        ("sfly-other", &["SFLY.base<0.5"]),
    ]);

    let note = conflict_note(
        "Sfly_Base@1.0.0",
        &[],
        "Sfly_Base",
        Some("1.0.0"),
        &others,
        &uv_output("Sfly_Base", "1.0.0", ""),
    )
    .expect("note");

    assert!(note.contains("sfly-base："), "{note}");
    assert!(
        note.contains("sfly-user（已安装） 要求 sfly-base>=2"),
        "{note}"
    );
    assert!(
        note.contains("sfly-other（已安装） 要求 SFLY.base<0.5"),
        "{note}"
    );
}

#[test]
fn requirements_that_uv_judges_differently_from_the_library_are_not_listed() {
    // 用真 uv 对照过：正在装的版本 × 别的节点包的要求，pep440_rs 说不满足、uv 却解得出来的就这两类，
    // 共 7 种：`===`（库按字符串比，uv 按版本比）、`!=X.*` 的前缀比版本的段数多（库只比到较短的那一段）。
    // 判断不一致时宁可不列。
    for (version, requirement) in [
        ("1.0.0", "sfly-base===1.0"),
        ("1.0", "sfly-base===1.0.0"),
        ("1.0.0+dev", "sfly-base===1.0.0"),
        ("1", "sfly-base!=1.1.*"),
        ("1.0", "sfly-base!=1.0.0.1.*"),
        ("1.0.0", "sfly-base!=1.0.0.1.*"),
        ("1.0", "sfly-base!=1.0.1.*"),
        ("0.4", "sfly-base!=0.4.1.*"),
        // 同类的别的写法：照样不判断。
        ("2.0", "sfly-base===1.0"),
        ("1.1", "sfly-base!=1.1.*"),
    ] {
        let others = requires(&[("sfly-user", &[requirement])]);
        assert_eq!(
            conflict_note(
                &format!("sfly-base@{version}"),
                &[],
                "sfly-base",
                Some(version),
                &others,
                &uv_output("sfly-base", version, "")
            ),
            None,
            "{version} {requirement}"
        );
    }
    // 方向相反、只会少列的 `==X.*` 不在其中，照常判断；`!=` 不带通配也照常判断。
    for (version, requirement) in [("1.5.0", "sfly-base==1.4.*"), ("1.4.1", "sfly-base!=1.4.1")] {
        let others = requires(&[("sfly-user", &[requirement])]);
        assert!(
            conflict_note(
                &format!("sfly-base@{version}"),
                &[],
                "sfly-base",
                Some(version),
                &others,
                &uv_output("sfly-base", version, "")
            )
            .is_some(),
            "{version} {requirement}"
        );
    }
}

#[test]
fn a_requirement_with_doubled_separators_is_a_requirement_on_the_package_itself() {
    // 别的节点包把对正在装的包的要求写成 `sfly__base`（连续的分隔符）：照样认得出是同一个包。5.0.0 都满足，
    // 没有凑出来的一对，也不会落回「写法不一样就列」的规则、列出两条其实都满足的要求。失败是 sfly-dep 的矛盾。
    let others = requires(&[
        ("sfly-a", &["sfly-dep>=2"]),
        ("sfly-b", &["sfly-dep<2"]),
        ("sfly-u1", &["sfly__base>=2"]),
        ("sfly-u2", &["sfly__base>=3"]),
    ]);

    let note = conflict_note(
        "sfly-base@5.0.0",
        &[],
        "sfly-base",
        Some("5.0.0"),
        &others,
        &uv_output(
            "sfly-base",
            "5.0.0",
            "  ╰─▶ Because you require sfly-dep>=2 and sfly-dep<2, we can conclude that your requirements are unsatisfiable.",
        ),
    )
    .expect("note");

    assert!(note.contains("sfly-a（已安装） 要求 sfly-dep>=2"), "{note}");
    assert!(
        !note.contains("sfly-u1") && !note.contains("sfly-u2"),
        "{note}"
    );
    assert!(
        !note.contains("sfly-base") && !note.contains("sfly--base"),
        "{note}"
    );
    // 它们真的挡路时（要求的版本比正在装的高）照常列出，写成什么样的名字都一样。
    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &others,
        &uv_output("sfly-base", "1.0.0", ""),
    )
    .expect("note");
    assert!(
        note.contains("sfly-u1（已安装） 要求 sfly__base>=2"),
        "{note}"
    );
    assert!(
        note.contains("sfly-u2（已安装） 要求 sfly__base>=3"),
        "{note}"
    );
    assert_eq!(note.matches("sfly-base：").count(), 1, "{note}");
}

#[test]
fn requirements_on_other_packages_and_the_replaced_copy_do_not_count() {
    // 别的包的要求（httpx>=2）和这个版本无关；已装的同名包自己（它就要被换掉）的要求也不算，不管它登记的名字
    // 是哪种写法。
    let others = requires(&[
        ("sfly-user", &["httpx>=2", "sfly-base-extra>=2"]),
        ("sfly-base", &["sfly-base>=2"]),
        ("Sfly__Base", &["sfly-base>=2"]),
    ]);
    assert_eq!(
        conflict_note(
            "sfly-base@1.0.0",
            &[],
            "sfly-base",
            Some("1.0.0"),
            &others,
            &uv_output("sfly-base", "1.0.0", "")
        ),
        None
    );
}

#[test]
fn versions_are_compared_by_pep_440_not_by_text() {
    let blocked = |version: &str, requirement: &str| {
        let others = requires(&[("sfly-user", &[requirement])]);
        conflict_note(
            &format!("sfly-base@{version}"),
            &[],
            "sfly-base",
            Some(version),
            &others,
            &uv_output("sfly-base", version, ""),
        )
        .is_some()
    };
    // 数值比较，不是字符串比较：1.10 比 1.9 大。
    assert!(!blocked("1.10.0", "sfly-base>=1.9"));
    assert!(blocked("1.9.0", "sfly-base>=1.10"));
    // 末尾补零相等。
    assert!(!blocked("1.0", "sfly-base==1.0.0"));
    // 预发布版本小于它的正式版。
    assert!(blocked("0.4.0rc1", "sfly-base>=0.4"));
    // 开发版本（`+dev` 是本地版本标签）：照 PEP 440，要求里没有本地标签时标签忽略不计。
    assert!(!blocked("1.0.0+dev", "sfly-base==1.0.0"));
    assert!(!blocked("1.0.0+dev", "sfly-base>=1.0.0"));
    assert!(blocked("1.0.0+dev", "sfly-base>=2"));
    // 兼容版本、通配、多个限制。
    assert!(!blocked("1.4.2", "sfly-base~=1.4"));
    assert!(blocked("2.0.0", "sfly-base~=1.4"));
    assert!(!blocked("1.4.2", "sfly-base==1.4.*"));
    assert!(blocked("1.5.0", "sfly-base==1.4.*"));
    assert!(blocked("1.0.0", "sfly-base>=1.0,<1.0"));
    // 括号和空白的写法、包名的另一种写法。
    assert!(blocked("1.0.0", "Sfly_Base (>=2)"));
}

#[test]
fn requirements_that_cannot_be_judged_are_not_listed() {
    let others = requires(&[
        (
            "url-user",
            &["sfly-base @ https://example.com/sfly_base-9.0-py3-none-any.whl"],
        ),
        ("garbage-user", &["this is not a requirement"]),
        ("sfly-c", &["sfly-base>=2"]),
    ]);
    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &others,
        &uv_output("sfly-base", "1.0.0", ""),
    )
    .expect("note");
    assert!(
        note.contains("sfly-c（已安装） 要求 sfly-base>=2"),
        "{note}"
    );
    assert!(
        !note.contains("url-user") && !note.contains("garbage-user"),
        "{note}"
    );
    // 正在装的版本自己读不懂：没有可判断的。
    assert_eq!(
        conflict_note(
            "sfly-base@x",
            &[],
            "sfly-base",
            Some("not a version"),
            &others,
            &uv_output("sfly-base", "x", "")
        ),
        None
    );
}

#[test]
fn requirements_with_a_marker_are_not_listed_even_when_they_would_apply() {
    // 环境标记不判断（不去问解释器）：带标记的要求当作不适用，不列。
    let others = requires(&[
        ("sfly-plain", &["sfly-base>=2"]),
        ("sfly-new", &["sfly-base>=2 ; python_version >= '3.9'"]),
        ("sfly-old", &["sfly-base>=2 ; python_version < '3.9'"]),
        ("sfly-extra", &["sfly-base>=2 ; extra == 'dev'"]),
        ("sfly-nospace", &["sfly-base>=2;sys_platform=='linux'"]),
    ]);
    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &others,
        &uv_output("sfly-base", "1.0.0", ""),
    )
    .expect("note");
    assert!(note.contains("sfly-plain（已安装）"), "{note}");
    for not_listed in ["sfly-new", "sfly-old", "sfly-extra", "sfly-nospace"] {
        assert!(!note.contains(not_listed), "{note}");
    }
    // 只有带标记的要求时没有可列的：不写说明。
    let only_marked = requires(&[("sfly-new", &["sfly-base>=2 ; python_version >= '3.9'"])]);
    assert_eq!(
        conflict_note(
            "sfly-base@1.0.0",
            &[],
            "sfly-base",
            Some("1.0.0"),
            &only_marked,
            &uv_output("sfly-base", "1.0.0", "")
        ),
        None
    );
}

#[test]
fn the_own_version_is_only_added_when_it_is_known() {
    // 读不到版本时，不写这一条。
    let others = requires(&[("sfly-user", &["sfly-std>=0.4"])]);
    let output = uv_output(
        "sfly-std",
        "dev",
        "  ╰─▶ Because only sfly-std<0.4 is available",
    );

    assert_eq!(
        conflict_note("sfly-std@dev", &[], "sfly-std", None, &others, &output),
        None
    );
}

#[test]
fn a_development_version_is_listed_with_the_version_in_its_metadata() {
    // `sfly dev` 构建的可编辑 wheel 的 METADATA 写的是带 `+dev` 的版本：读得到，照常写出来。
    let others = requires(&[("sfly-user", &["sfly-base>=2"])]);
    let note = conflict_note(
        "sfly-base@dev",
        &[],
        "sfly-base",
        Some("1.0.0+dev"),
        &others,
        &uv_output("sfly-base", "dev", ""),
    )
    .expect("note");
    assert!(
        note.contains("sfly-base@dev（正在装） 要求 sfly-base==1.0.0+dev"),
        "{note}"
    );
}

#[test]
fn the_package_being_installed_comes_first_and_is_not_cut_by_the_limit() {
    // 别的包的冲突（这里 25 个包各有两种写法，名字也排在前面）不会把正在装的包挤到上限之外。
    let mut others: BTreeMap<String, Vec<String>> = (0..2)
        .map(|i| (format!("sfly-u{i:02}"), vec!["sfly-zeta>=2".to_string()]))
        .collect();
    for i in 0..25 {
        others.insert(
            format!("sfly-x{i:02}"),
            vec![format!("aa{i:02}<1"), format!("aa{i:02}>=1")],
        );
    }

    let note = conflict_note(
        "sfly-zeta@1.0.0",
        &[],
        "sfly-zeta",
        Some("1.0.0"),
        &others,
        &uv_output("sfly-zeta", "1.0.0", ""),
    )
    .expect("note");

    let own = note.find("sfly-zeta：").expect("own group listed");
    let other = note.find("aa00：").expect("another group listed");
    assert!(own < other, "{note}");
    assert!(
        note.contains("sfly-u01（已安装） 要求 sfly-zeta>=2"),
        "{note}"
    );
    assert!(note.contains("没有列出"), "{note}");
}

#[test]
fn at_most_twenty_pairs_are_listed_and_the_rest_are_counted() {
    let others: BTreeMap<String, Vec<String>> = (0..40)
        .map(|i| (format!("sfly-u{i:02}"), vec!["sfly-base>=2".to_string()]))
        .collect();

    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &others,
        &uv_output("sfly-base", "1.0.0", ""),
    )
    .expect("note");

    let pairs = note.lines().filter(|l| l.contains(" 要求 ")).count();
    assert_eq!(pairs, 20, "{note}");
    // 正在装的那一条加 40 个挡路的，一共 41 对，列了 20 对。
    assert!(note.contains("另有 21 对没有列出"), "{note}");
    assert!(note.contains("怎么办"), "{note}");
    // 不超过上限时不写这一句。
    let few: BTreeMap<String, Vec<String>> = (0..19)
        .map(|i| (format!("sfly-u{i:02}"), vec!["sfly-base>=2".to_string()]))
        .collect();
    let note = conflict_note(
        "sfly-base@1.0.0",
        &[],
        "sfly-base",
        Some("1.0.0"),
        &few,
        &uv_output("sfly-base", "1.0.0", ""),
    )
    .expect("note");
    assert!(!note.contains("没有列出"), "{note}");
    assert_eq!(note.lines().filter(|l| l.contains(" 要求 ")).count(), 20);
}
