//! 进程树终止（`sfly_agent::process_tree`）：超时、取消共用的抽象。Linux 下用进程组实现。
#![cfg(unix)]

mod support;

use std::path::Path;
use std::time::{Duration, Instant};

use sfly_agent::process_tree::{ProcessTree, task_groups};
use support::{assert_all_gone, wait_until};

/// 等到 pid 文件写好，读出其中的 PID。
async fn read_pids(path: &Path) -> Vec<u32> {
    let written = || std::fs::read_to_string(path).is_ok_and(|text| !text.trim().is_empty());
    wait_until(&format!("pid 文件 {} 写好", path.display()), written).await;
    std::fs::read_to_string(path)
        .unwrap()
        .split_whitespace()
        .map(|p| p.parse().unwrap())
        .collect()
}

/// `sh -c script`，script 里用 `$PIDS` 指向 pid 文件。
fn shell(script: &str, pid_file: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("sh");
    command.arg("-c").arg(script).env("PIDS", pid_file);
    command
}

#[tokio::test]
async fn wait_returns_the_exit_status_without_killing_anything() {
    let mut tree = ProcessTree::spawn(&mut tokio::process::Command::new("true")).unwrap();
    assert!(tree.wait().await.unwrap().success());
}

#[tokio::test]
async fn terminate_kills_the_leader_and_all_descendants() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pids");
    let mut tree = ProcessTree::spawn(&mut shell(
        "sleep 30 & echo $$ $! > \"$PIDS\"; wait",
        &pid_file,
    ))
    .unwrap();
    let pids = read_pids(&pid_file).await;
    assert_eq!(pids.len(), 2);

    let started = Instant::now();
    let status = tree.terminate(Duration::from_secs(10)).await.unwrap();
    assert!(!status.success());
    // 进程响应 SIGTERM，不需要等满宽限期。
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_all_gone(&pids).await;
}

#[tokio::test]
async fn processes_ignoring_sigterm_are_killed_after_the_grace_period() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pids");
    let mut tree = ProcessTree::spawn(&mut shell(
        "trap '' TERM; sleep 30 & echo $$ $! > \"$PIDS\"; wait",
        &pid_file,
    ))
    .unwrap();
    let pids = read_pids(&pid_file).await;

    let started = Instant::now();
    tree.terminate(Duration::from_millis(500)).await.unwrap();
    assert!(started.elapsed() >= Duration::from_millis(500));
    assert_all_gone(&pids).await;
}

#[tokio::test]
async fn descendants_are_killed_even_when_the_leader_exits_on_sigterm_first() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pids");
    // 后代忽略 SIGTERM，组长不忽略：组长退出后，剩下的后代在宽限期后仍要被强制杀掉。
    let mut tree = ProcessTree::spawn(&mut shell(
        "(trap '' TERM; exec sleep 30) & echo $$ $! > \"$PIDS\"; wait",
        &pid_file,
    ))
    .unwrap();
    let pids = read_pids(&pid_file).await;
    #[allow(clippy::disallowed_methods)]
    // 等子 shell 装好忽略 SIGTERM 的 trap，pid 文件写好时它可能还没装
    tokio::time::sleep(Duration::from_millis(100)).await;

    let started = Instant::now();
    tree.terminate(Duration::from_millis(500)).await.unwrap();
    assert!(started.elapsed() >= Duration::from_millis(500));
    assert_all_gone(&pids).await;
}

/// 按任务登记的进程组：`spawn_for_task` 之后能在 `task_groups()` 里看到它，[`ProcessTree`] 被丢弃之后没有。
#[tokio::test]
async fn a_tree_spawned_for_a_task_is_registered_until_it_is_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let task_id = "task-groups-registered".to_string();
    let tree = ProcessTree::spawn_for_task(
        tokio::process::Command::new("sleep").arg("30"),
        dir.path().join("cancel"),
        task_id.clone(),
        3,
    )
    .unwrap();
    let pid = tree.id().expect("组长还在");
    let pgid = i32::try_from(pid).unwrap();

    let groups = task_groups();
    assert!(
        groups.contains(&(pgid, task_id.clone(), 3)),
        "进程组 {pgid} 不在任务进程组里：{groups:?}"
    );

    drop(tree);
    let groups = task_groups();
    assert!(
        !groups.iter().any(|(p, _, _)| *p == pgid),
        "丢弃之后还在：{groups:?}"
    );

    // drop 只是不再登记，进程还在（执行器自己会等它）；测试结束时收掉它。
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(pgid),
        nix::sys::signal::Signal::SIGKILL,
    );
}

/// 能力调用（不是任务）的进程组不进 `task_groups()`：主机快照只报任务的占用（#287）。
#[tokio::test]
async fn a_tree_that_is_not_a_task_is_not_in_the_task_groups() {
    let dir = tempfile::tempdir().unwrap();
    let mut tree = ProcessTree::spawn_cancellable(
        tokio::process::Command::new("sleep").arg("30"),
        dir.path().join("cancel"),
    )
    .unwrap();
    let pgid = i32::try_from(tree.id().expect("组长还在")).unwrap();

    assert!(
        !task_groups().iter().any(|(p, _, _)| *p == pgid),
        "不是任务的进程组出现在任务进程组里"
    );

    tree.terminate(Duration::from_secs(5)).await.unwrap();
}
