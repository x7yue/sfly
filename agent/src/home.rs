//! Agent 的统一目录 `SFLY_HOME`（默认 `~/.sfly`）：
//!
//! ```text
//! $SFLY_HOME/
//!   bin/        Agent 二进制（以及 Agent 管理的 uv）
//!   venv/       共享 venv（--venv 的默认值）
//!   work/       任务工作目录的根目录（--work-dir 的默认值），dev socket 默认是 work/agent.sock
//!   agent.env   配置文件
//! ```
//!
//! `agent.env` 每行一个 `KEY=VALUE`，键是 Agent 对应参数的环境变量名（如 `SFLY_SERVER`、`SFLY_AGENT_NAME`）；
//! 空行和 `#` 开头的行忽略，值两侧的空白去掉，整个值被一对 `"` 或 `'` 包住时去掉引号（不处理转义）。
//! 优先级：命令行参数 > 环境变量 > `agent.env` > 默认值。值为空的行视为没有设置。
//! 行只按 `\n` 分开，两侧去掉的空白是 Unicode White_Space（docs/ARCHITECTURE.md §5.1）；格式细节与 SDK 命令行
//! 共读 `testdata/agent-env-cases.json`。

use std::path::{Path, PathBuf};

use anyhow::Context as _;

/// 配置文件名。
pub const ENV_FILE: &str = "agent.env";

/// `agent.env` 里给 `sfly` CLI 用的键（控制面 HTTP 地址），Agent 不使用。
pub const CLI_ONLY_KEYS: &[&str] = &["SFLY_CONTROL_PLANE_URL"];

/// 开关的取值（与 clap 的 `BoolishValueParser` 相同）：y/yes/t/true/on/1 为真，n/no/f/false/off/0 为假，大小写不敏感；
/// 其他值为 None。
pub fn boolish(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" | "t" | "true" | "on" | "1" => Some(true),
        "n" | "no" | "f" | "false" | "off" | "0" => Some(false),
        _ => None,
    }
}

/// `SFLY_HOME`：环境变量 `SFLY_HOME`，否则 `$HOME/.sfly`；两者都没有时为 None。返回绝对路径。
pub fn resolve() -> Option<PathBuf> {
    let home = match std::env::var_os("SFLY_HOME").filter(|v| !v.is_empty()) {
        Some(home) => PathBuf::from(home),
        None => PathBuf::from(std::env::var_os("HOME").filter(|v| !v.is_empty())?).join(".sfly"),
    };
    Some(std::path::absolute(&home).unwrap_or(home))
}

/// 解析 `agent.env` 的内容；格式不对的行记入第二个返回值（行号从 1 开始）。
pub fn parse_env_file(text: &str) -> (Vec<(String, String)>, Vec<usize>) {
    let mut entries = Vec::new();
    let mut invalid = Vec::new();
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            invalid.push(index + 1);
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            invalid.push(index + 1);
            continue;
        }
        let value = value.trim();
        let value = ['"', '\'']
            .iter()
            .find_map(|q| {
                value
                    .strip_prefix(*q)
                    .and_then(|v| v.strip_suffix(*q))
                    .filter(|_| value.len() >= 2)
            })
            .unwrap_or(value);
        if !value.is_empty() {
            entries.push((key.to_string(), value.to_string()));
        }
    }
    (entries, invalid)
}

/// 读取 `<home>/agent.env`；文件不存在时为空。格式不对的行在标准错误告警后跳过。
pub fn read_env_file(home: &Path) -> anyhow::Result<Vec<(String, String)>> {
    let path = home.join(ENV_FILE);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let (entries, invalid) = parse_env_file(&text);
    for line in invalid {
        eprintln!(
            "ignored line {line} of {}: expected KEY=VALUE",
            path.display()
        );
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;

    use super::parse_env_file;

    /// 用例表 `testdata/agent-env-cases.json`：正常用例和已知差异，断言方式相同。
    #[derive(Deserialize)]
    struct Table {
        cases: Vec<Case>,
        known_differences: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        text: String,
        rust: RustSide,
        python: PythonSide,
    }

    /// Agent（这里的 `parse_env_file`）的期望：有序条目（同名键都保留）和格式不对的行号（从 1 起）。
    #[derive(Deserialize)]
    struct RustSide {
        entries: Vec<(String, String)>,
        invalid_lines: Vec<usize>,
    }

    /// SDK 命令行（sdk/python/src/sfly/cli/home.py）的期望：有效配置，同名的后一个覆盖。
    #[derive(Deserialize)]
    struct PythonSide {
        effective: BTreeMap<String, String>,
    }

    #[test]
    fn parses_comments_quotes_and_blank_values() {
        let (entries, invalid) = parse_env_file(
            "# 注释\n\n SFLY_A = 1 \nSFLY_B=\"two words\"\nSFLY_C='x=y'\nSFLY_D=\nnot a pair\nSFLY_E=\"\n",
        );
        let pairs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        assert_eq!(
            pairs,
            [
                ("SFLY_A", "1"),
                ("SFLY_B", "two words"),
                ("SFLY_C", "x=y"),
                ("SFLY_E", "\"")
            ]
        );
        assert_eq!(invalid, [7]);
    }

    /// 读两端共用的用例表：先断言 Agent 自己那份（有序条目、格式不对的行号），再断言两端读同一个文件
    /// ——把条目按顺序覆盖成对象（同名的后一个赢）应与 SDK 的 effective 相同。
    #[test]
    fn reads_the_shared_agent_env_cases() {
        let table: Table =
            serde_json::from_str(include_str!("../../testdata/agent-env-cases.json"))
                .expect("testdata/agent-env-cases.json 是 JSON");
        assert!(!table.cases.is_empty(), "用例表里没有用例");
        for case in table.cases.iter().chain(&table.known_differences) {
            let (entries, invalid) = parse_env_file(&case.text);
            assert_eq!(entries, case.rust.entries, "{}: 条目", case.name);
            assert_eq!(
                invalid, case.rust.invalid_lines,
                "{}: 格式不对的行号",
                case.name
            );
            let folded: BTreeMap<&str, &str> = entries
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            let effective: BTreeMap<&str, &str> = case
                .python
                .effective
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            assert_eq!(
                folded, effective,
                "{}: 覆盖后应与 SDK 的有效配置相同",
                case.name
            );
        }
    }
}
