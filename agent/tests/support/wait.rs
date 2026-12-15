//! 等条件、等文件、等进程结束的辅助，以及被终止任务日志的断言。
//! 测试里等条件都走这里，不自己 sleep 轮询。

use std::path::Path;
use std::time::Duration;

use sfly_agent::proto::{LogLevel, LogLine};

/// 等待条件成立的默认超时。
pub const WAIT: Duration = Duration::from_secs(20);

/// 等到 `check` 成立（看的是假控制面收不到的东西，例如文件；消息用 [`super::FakeControlPlane::wait_for`]）。
pub async fn wait_until(what: &str, check: impl Fn() -> bool) {
    wait_until_within(what, WAIT, check).await;
}

/// 同 [`wait_until`]，超时用 `timeout`（准备环境这类本来就慢的事）。测试里等条件都经它，不自己 sleep 轮询。
#[allow(clippy::disallowed_methods)] // 等待辅助本身要隔一段时间再看
pub async fn wait_until_within(what: &str, timeout: Duration, check: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + timeout;
    while !check() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 进程是否还活着（僵尸进程算已经结束）。
pub fn alive(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        // 第三个字段是状态；命令名在括号里，可能有空格，从最后一个 ')' 之后取。
        Ok(stat) => !stat
            .rsplit_once(')')
            .is_some_and(|(_, rest)| rest.trim_start().starts_with(['Z', 'X'])),
        Err(_) => false,
    }
}

/// 等到这些进程都结束。
pub async fn assert_all_gone(pids: &[u32]) {
    wait_until(&format!("进程 {pids:?} 都结束"), || {
        !pids.iter().any(|&p| alive(p))
    })
    .await;
}

/// 等到 `path` 有内容（还不存在、还是空的都算没有），返回内容。
pub async fn wait_for_file(path: &Path) -> String {
    let readable = || std::fs::read_to_string(path).is_ok_and(|text| !text.is_empty());
    wait_until(&format!("{} 有内容", path.display()), readable).await;
    std::fs::read_to_string(path).expect("刚读到过的文件")
}

/// 等到 `path` 存在（文件或目录，可以是空的）。
pub async fn wait_for_path(path: &Path) {
    wait_until(&format!("{} 出现", path.display()), || path.exists()).await;
}

/// 任务被取消、超时或被停止子流程节点停止（节点里收到 `Cancelled`）时的日志：正常终止不是节点出错，
/// 没有 WARN 和 ERROR 级的行、没有堆栈，只有一行 INFO 记录写明被终止。
pub fn assert_quiet_termination(logs: &[LogLine]) {
    let texts: Vec<_> = logs.iter().map(|l| (l.level(), l.text.as_str())).collect();
    // 被终止已经由任务状态（已停止、已取消、超时）表达，日志里不留需要处理的问题：不是 WARN，更不是 ERROR。
    assert!(
        logs.iter()
            .all(|l| !matches!(l.level(), LogLevel::Warn | LogLevel::Error)),
        "被终止的任务不写 WARN 和 ERROR 级的行：{texts:?}"
    );
    assert!(
        logs.iter().all(|l| !l.text.contains("Traceback")),
        "被终止的任务不写堆栈：{texts:?}"
    );
    let terminated: Vec<_> = logs
        .iter()
        .filter(|l| l.text.contains("被终止"))
        .map(|l| l.level())
        .collect();
    assert_eq!(terminated, vec![LogLevel::Info], "{texts:?}");
}
