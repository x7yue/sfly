//! uv 解析不出依赖时补的说明：哪几个节点包对同一个包的版本要求互相不能同时满足（#637、#653、#703）。

use std::collections::BTreeMap;
use std::str::FromStr as _;

use pep440_rs::{Operator, Version, VersionSpecifiers};

use super::requirements::{canonical_name, requirement_name, same_name, version_requirement};

/// uv 解析不出依赖时输出里的这一句。
const UV_NO_SOLUTION: &str = "No solution found";

/// 补的说明最多列这么多对（节点包，要求）：已安装的节点包很多时说明能到几十 KB，再多的只写个数。
const NOTE_LIMIT: usize = 20;

/// uv 没能解析出依赖（版本要求互相矛盾）时，在 uv 的输出后面补一段：共享 venv 里一个包只能有一个版本，
/// 哪几个节点包对同一个包的版本要求互相不能同时满足、各要什么。`label` 是这次要装的节点包（`名字@版本`），`requires` 是它的
/// Requires-Dist，`version` 是它自己的版本，`others` 是共享 venv 里其他节点包的依赖。没有这样的包、或者失败不是
/// 依赖解析造成的时返回 None。
///
/// 补这一段是因为 uv 只写「你要求 sfly-std<0.4」：其他已装节点包的依赖是作为一份要求清单交给 uv 的，uv 不知道
/// 它们来自哪个包。正在装的这个包本身也是清单里的一条要求（wheel 文件把它钉在这一个版本上，写成 `名字==版本`）：
/// 别的已装节点包要求它的另一个版本时（典型的是标准节点包 `sfly-std` 的 0.3.0 和依赖 `sfly-std>=0.4` 的节点包），
/// 冲突的就是这条，要写出来，不然这一包只剩一条要求、说明不出现（#637、#653）。
///
/// 什么时候把正在装的版本也算一条，不看 uv 的文字（交给 uv 的命令行里就有这个包的名字，它自己的依赖卷进失败时 uv
/// 也会写到它，文字分不开这些情况）：按 PEP 440 算，别的已装节点包对它的要求里，正在装的版本**不满足**的才列，
/// 和它自己的那一条配成一对；都满足时不列这一包，失败是别的原因造成的。要求的写法只认「包名、可选的方括号、版本限制」
/// （`version_requirement`），带环境标记的、URL 形式的、没有版本限制的、拆不出来的都当作不适用，不列。整段说明里一对都没有时
/// 返回 None，不写「怎么办」。
///
/// 别的包（节点包共同依赖的第三方库、别的节点包）的分组也一样（#703）：只列确实不能同时满足的要求
/// （`conflicting_requirements`，按版本区间算）；彼此相容的（`>=0.25` 和 `>=0.20`）不列，判断不了的（带标记的、
/// URL 形式的、`===`、`!=X.*`、算不了的写法）不列，说明里只留 uv 的原话。
///
/// uv 提示的 `--index-strategy unsafe-best-match` 不能用（它让 PyPI 上同名的包顶替平台自己的包），
/// 输出里有这个提示时一并说明。
pub(super) fn conflict_note(
    label: &str,
    requires: &[String],
    package: &str,
    version: Option<&str>,
    others: &BTreeMap<String, Vec<String>>,
    uv_output: &str,
) -> Option<String> {
    if !uv_output.contains(UV_NO_SOLUTION) {
        return None;
    }
    // 正在装的包的名字和版本：它的要求和钉住自己的那一条都写成「<label>（正在装）」。
    let installing = format!("{label}（正在装）");
    let own_name = requirement_name(package);
    // 每一组是一个包和要求它的各方；正在装的包自己的那一组放在最前面，它是最常见的原因，也不会被下面的上限截掉。
    let mut groups: Vec<(String, Vec<(String, String)>)> = Vec::new();
    if let Some(version) = version {
        let blockers = blockers(package, version, others);
        if !blockers.is_empty() {
            let mut list = vec![(installing.clone(), format!("{package}=={version}"))];
            list.extend(blockers);
            groups.push((own_name.clone(), list));
        }
    }
    let mut by_name: BTreeMap<String, Vec<(String, &str)>> = BTreeMap::new();
    for requirement in requires {
        by_name
            .entry(requirement_name(requirement))
            .or_default()
            .push((installing.clone(), requirement));
    }
    for (name, list) in others {
        if same_name(name, package) {
            continue;
        }
        for requirement in list {
            by_name
                .entry(requirement_name(requirement))
                .or_default()
                .push((format!("{name}（已安装）"), requirement));
        }
    }
    for (name, list) in by_name {
        // 对正在装的包自己的要求上面已经按版本判断过了。
        if name == own_name {
            continue;
        }
        // 别的包：只列确实不能同时满足的那几条（#703）。
        let requirements: Vec<&str> = list.iter().map(|(_, r)| *r).collect();
        let involved = conflicting_requirements(&requirements);
        if involved.is_empty() {
            continue;
        }
        groups.push((
            name,
            involved
                .into_iter()
                .map(|Involved { index, alone }| {
                    let requirement = if alone {
                        format!("{}（这一条自己就满足不了）", list[index].1)
                    } else {
                        list[index].1.to_string()
                    };
                    (list[index].0.clone(), requirement)
                })
                .collect(),
        ));
    }
    if groups.is_empty() {
        return None;
    }
    let total: usize = groups.iter().map(|(_, list)| list.len()).sum();
    let mut lines = Vec::new();
    let mut shown = 0;
    for (name, list) in &groups {
        let room = NOTE_LIMIT - shown;
        if room == 0 {
            break;
        }
        // 一组放不下时只列前面几条（先列的是一对冲突的两方）；连两条都放不下就整组不列，算在「另有 N 对」里，
        // 免得只露出冲突的一方。
        let take = match list.len() {
            len if len <= room => len,
            _ if room >= 2 => room,
            _ => continue,
        };
        lines.push(format!("  {name}："));
        lines.extend(
            list[..take]
                .iter()
                .map(|(owner, r)| format!("    {owner} 要求 {r}")),
        );
        shown += take;
    }
    if total > shown {
        lines.push(format!("  另有 {} 对没有列出", total - shown));
    }
    let mut note = format!(
        "依赖冲突：共享 venv 里一个包只能有一个版本，下面这些版本要求互相不能同时满足：\n{}\n\
         怎么办：让这些节点包要求的版本一致（把它们和锁定了它们的场景一起升级），\
         或者把互相冲突的节点包分到不同的 Agent 上：一台 Agent 上所有节点包共用一个环境",
        lines.join("\n")
    );
    if uv_output.contains("unsafe-best-match") {
        note.push_str(
            "\n不要照 uv 的提示改用 --index-strategy unsafe-best-match：Agent 有意不用它，\
             让平台自己的包（sfly、sfly-std）只来自控制面的包索引，不会被 PyPI 上同名的包顶替。",
        );
    }
    Some(note)
}

/// 别的已装节点包对 `package` 的要求里，正在装的 `version` 不满足的（按 PEP 440，本地版本标签照规矩忽略），
/// 每条是（`名字（已安装）`，要求原文）。只认能拆出「包名、版本限制」的要求（`version_requirement`），判断不了的不列。
fn blockers(
    package: &str,
    version: &str,
    others: &BTreeMap<String, Vec<String>>,
) -> Vec<(String, String)> {
    let Ok(version) = Version::from_str(version) else {
        return Vec::new();
    };
    let wanted = canonical_name(package);
    let mut found = Vec::new();
    for (name, list) in others {
        if same_name(name, package) {
            continue;
        }
        for text in list {
            let Some((required, specifiers)) = version_requirement(text) else {
                continue;
            };
            if required == wanted && !specifiers.contains(&version) {
                found.push((format!("{name}（已安装）"), text.clone()));
            }
        }
    }
    found
}

/// 一条要求对版本的限制，只留下判断「几条要求有没有共同能满足的版本」要用的：下界、上界、钉死的版本、排除的版本。
#[derive(Default)]
struct Limits {
    /// 下界（版本，含不含这个版本）。
    lower: Option<(Version, bool)>,
    /// 上界（版本，含不含这个版本）。
    upper: Option<(Version, bool)>,
    /// `==X` 钉死的版本。
    points: Vec<Version>,
    /// `!=X` 排除的版本。
    excluded: Vec<Version>,
}

impl Limits {
    fn tighten_lower(&mut self, version: Version, inclusive: bool) {
        self.lower = Some(match self.lower.take() {
            None => (version, inclusive),
            Some((v, i)) => match v.cmp(&version) {
                std::cmp::Ordering::Less => (version, inclusive),
                std::cmp::Ordering::Greater => (v, i),
                // 同一个版本：不含的更严。
                std::cmp::Ordering::Equal => (v, i && inclusive),
            },
        });
    }

    fn tighten_upper(&mut self, version: Version, inclusive: bool) {
        self.upper = Some(match self.upper.take() {
            None => (version, inclusive),
            Some((v, i)) => match v.cmp(&version) {
                std::cmp::Ordering::Greater => (version, inclusive),
                std::cmp::Ordering::Less => (v, i),
                std::cmp::Ordering::Equal => (v, i && inclusive),
            },
        });
    }

    fn merge(&mut self, other: &Limits) {
        if let Some((v, i)) = &other.lower {
            self.tighten_lower(v.clone(), *i);
        }
        if let Some((v, i)) = &other.upper {
            self.tighten_upper(v.clone(), *i);
        }
        self.points.extend(other.points.iter().cloned());
        self.excluded.extend(other.excluded.iter().cloned());
    }

    /// 这些限制合起来有没有可能一个版本也满足不了：只在**确定**满足不了时才是 true，拿不准的当作能满足。
    /// 按版本的先后次序算，不管预发布、后发布的细则（那些只会让能满足的版本更少，不会更多），所以「满足不了」
    /// 的判断总是对的，漏掉的只是少列。
    fn unsatisfiable(&self) -> bool {
        let above_lower = |v: &Version| match &self.lower {
            Some((l, inclusive)) => v > l || (v == l && *inclusive),
            None => true,
        };
        let below_upper = |v: &Version| match &self.upper {
            Some((u, inclusive)) => v < u || (v == u && *inclusive),
            None => true,
        };
        if let Some(point) = self.points.first() {
            return self.points.iter().any(|p| p != point)
                || !above_lower(point)
                || !below_upper(point)
                || self.excluded.contains(point);
        }
        match (&self.lower, &self.upper) {
            (Some((l, l_inclusive)), Some((u, u_inclusive))) => match l.cmp(u) {
                std::cmp::Ordering::Greater => true,
                // 下界和上界是同一个版本：只剩这一个版本，要含在内、也没被排除。
                std::cmp::Ordering::Equal => {
                    !(*l_inclusive && *u_inclusive) || self.excluded.contains(l)
                }
                std::cmp::Ordering::Less => false,
            },
            _ => false,
        }
    }
}

/// 版本前缀（`X.Y.*`、`~=X.Y.Z` 的 `X.Y`）里最小的版本 `X.Y.dev0`，和最后一段加一的版本 `X.(Y+1).dev0`
/// （前缀的版本都在这两个之间，下界含、上界不含）。最后一段已经是 u64 的最大值、加不了一的返回 None：判断不了。
fn prefix_bounds(prefix: &Version) -> Option<(Version, Version)> {
    let release = prefix.release();
    let version = |release: Vec<u64>| {
        Version::new(release)
            .with_epoch(prefix.epoch())
            .with_dev(Some(0))
    };
    let mut next = release.to_vec();
    *next.last_mut()? = next.last()?.checked_add(1)?;
    Some((version(release.to_vec()), version(next)))
}

/// 一条要求的版本限制换成 [`Limits`]；有判断不了的写法（`===`、`!=X.*`、带本地标签的版本）时为 None。
fn limits(specifiers: &VersionSpecifiers) -> Option<Limits> {
    let mut limits = Limits::default();
    for specifier in specifiers.iter() {
        let version = specifier.version();
        if !version.local().is_empty() {
            return None;
        }
        match specifier.operator() {
            Operator::GreaterThanEqual => limits.tighten_lower(version.clone(), true),
            Operator::GreaterThan => limits.tighten_lower(version.clone(), false),
            Operator::LessThanEqual => limits.tighten_upper(version.clone(), true),
            Operator::LessThan => limits.tighten_upper(version.clone(), false),
            Operator::Equal => limits.points.push(version.clone()),
            Operator::NotEqual => limits.excluded.push(version.clone()),
            Operator::EqualStar => {
                let (low, high) = prefix_bounds(version)?;
                limits.tighten_lower(low, true);
                limits.tighten_upper(high, false);
            }
            Operator::TildeEqual => {
                // `~=X.Y.Z` 就是 `>=X.Y.Z, ==X.Y.*`（至少两段，读的时候已经查过）。
                let release = version.release();
                let prefix = Version::new(&release[..release.len().checked_sub(1)?])
                    .with_epoch(version.epoch());
                let (_, high) = prefix_bounds(&prefix)?;
                limits.tighten_lower(version.clone(), true);
                limits.tighten_upper(high, false);
            }
            _ => return None,
        }
    }
    Some(limits)
}

/// 同一个包的几条要求里，有问题的那一条在 `requirements` 里的位置。
struct Involved {
    index: usize,
    /// 这一条自己就满足不了（`x>=2,<1`），不是和别的要求冲突。
    alone: bool,
}

/// 同一个包的几条要求里，确定有问题的那些：自己就满足不了的（单独列出，不拿它去和别的配对），彼此不能同时满足的
/// （两两比较，涉及的都列出来）。判断不了的要求（读不懂、带环境标记、URL 形式、没有版本限制、`===`、`!=X.*`、
/// 版本带本地标签、版本段太大）不参与，当作不适用。两两都能满足、三条以上合起来满足不了时（`>=2`、`<=2`、`!=2`），
/// 逐条试着去掉：去掉之后剩下的仍然满足不了，这一条就不列，列出的是去掉哪一条都不再矛盾的那几条。
///
/// 顺序：先是一对冲突的（说明被截短时，冲突的两方各至少露出一条），再是别的涉及的，最后是自己就满足不了的。
fn conflicting_requirements(requirements: &[&str]) -> Vec<Involved> {
    let judged: Vec<(usize, Limits)> = requirements
        .iter()
        .enumerate()
        .filter_map(|(i, text)| {
            let (_, specifiers) = version_requirement(text)?;
            Some((i, limits(&specifiers)?))
        })
        .collect();
    let (alone, judged): (Vec<_>, Vec<_>) = judged
        .into_iter()
        .partition(|(_, limit)| limit.unsatisfiable());
    let together = |limits: &[&Limits]| {
        let mut together = Limits::default();
        for limit in limits {
            together.merge(limit);
        }
        together.unsatisfiable()
    };
    let mut involved = Vec::new();
    for (a, (i, first)) in judged.iter().enumerate() {
        for (j, second) in &judged[a + 1..] {
            if together(&[first, second]) {
                for index in [*i, *j] {
                    if !involved.contains(&index) {
                        involved.push(index);
                    }
                }
            }
        }
    }
    if involved.is_empty() && judged.len() > 2 {
        let mut keep: Vec<usize> = (0..judged.len()).collect();
        if together(&keep.iter().map(|&k| &judged[k].1).collect::<Vec<_>>()) {
            for k in 0..judged.len() {
                let without: Vec<usize> = keep.iter().copied().filter(|&x| x != k).collect();
                if together(&without.iter().map(|&x| &judged[x].1).collect::<Vec<_>>()) {
                    keep = without;
                }
            }
            involved = keep.into_iter().map(|k| judged[k].0).collect();
        }
    }
    involved
        .into_iter()
        .map(|index| Involved {
            index,
            alone: false,
        })
        .chain(
            alone
                .into_iter()
                .map(|(index, _)| Involved { index, alone: true }),
        )
        .collect()
}

#[cfg(test)]
mod group_tests;
#[cfg(test)]
mod note_tests;
