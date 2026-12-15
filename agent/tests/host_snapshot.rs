//! 主机快照（#287）：Agent 连上之后按 Welcome 下发的间隔采集本机，作为 `AgentMessage.host_snapshot` 上报。
//!
//! `/proc` 解析的纯函数在 `agent/src/host/parse.rs` 的单元测试里；这里跑真实的 Agent 二进制和真实的假控制面，
//! 只证明整条发送路径：Welcome 里的间隔生效、采的是本机、发在 Hello 之后、会话结束后停下，
//! 每个正在执行的任务的进程占用（#287 之二）也在这条路径上。

mod support;

use std::time::Duration;

use serde_json::json;
use sfly_agent::proto::{
    CancelTask, HostSnapshot, HostTaskUsage, TaskStatus, agent_message, server_message,
};
use support::{
    AgentOptions, FakeControlPlane, alive, assert_all_gone, spawn_agent, stub_task, wait_for_file,
};

/// Welcome 里给的主机快照间隔。Agent 会把它提到下限 1 秒（`host::MIN_INTERVAL`）：再小就成了忙循环。
const INTERVAL: Duration = Duration::from_millis(200);

/// 会话结束后先等这么久，让断开前已经发出、还在路上的那条落地：基线从这里开始算。
const SETTLE: Duration = Duration::from_millis(300);

/// 会话结束后等的时长：两个上报间隔（Agent 实际按 1 秒采），这段时间里够采一轮了。
const AFTER_ENDING: Duration = Duration::from_millis(2500);

/// 已经收到的快照（按到达顺序），只看 `session` 这个会话里的。
fn snapshots_in(all: &[support::Received], session: usize) -> Vec<HostSnapshot> {
    all.iter()
        .filter(|r| r.session == session)
        .filter_map(|r| match &r.message.body {
            Some(agent_message::Body::HostSnapshot(snapshot)) => Some(snapshot.clone()),
            _ => None,
        })
        .collect()
}

/// 假控制面 + 一个连上它的 Agent：Welcome 里带上主机快照的间隔。
async fn start() -> (FakeControlPlane, support::AgentProcess) {
    let cp = FakeControlPlane::start().await;
    cp.set_host_snapshot_interval(INTERVAL);
    let agent = spawn_agent(AgentOptions::new(&cp.url, "agent-host"));
    cp.hello(0).await;
    (cp, agent)
}

#[tokio::test]
async fn the_welcome_interval_starts_the_snapshots_after_the_hello() {
    let (cp, _agent) = start().await;
    cp.wait_for("a host snapshot", |all| {
        (!snapshots_in(all, 0).is_empty()).then_some(())
    })
    .await;

    // 快照是收下 Welcome 之后才开始采的：第一条在 Hello 后面。
    let received = cp.received_with_session();
    let kinds: Vec<&str> = received
        .iter()
        .map(|r| match &r.message.body {
            Some(agent_message::Body::Hello(_)) => "hello",
            Some(agent_message::Body::HostSnapshot(_)) => "snapshot",
            _ => "other",
        })
        .collect();
    let hello = kinds
        .iter()
        .position(|kind| *kind == "hello")
        .expect("hello");
    let snapshot = kinds
        .iter()
        .position(|kind| *kind == "snapshot")
        .expect("snapshot");
    assert!(hello < snapshot, "快照发在 Hello 之后：{kinds:?}");
}

#[tokio::test]
async fn the_snapshot_is_measured_on_this_machine_and_keeps_coming() {
    let (cp, _agent) = start().await;
    let first = cp
        .wait_for("a host snapshot", |all| {
            snapshots_in(all, 0).into_iter().next()
        })
        .await;
    // 真的是从这台机器采的，不是填的占位：主机名有值，内存有总量，CPU 有读数。
    let host = first.host.as_ref().expect("主机信息");
    assert!(!host.hostname.is_empty(), "{host:?}");
    let memory = first.memory.as_ref().expect("内存");
    assert!(memory.total_bytes > 0, "{memory:?}");
    assert!(first.cpu.is_some(), "{first:?}");
    // 至少报出一个分区，而且总容量读得出来（statvfs 真的跑到了）。
    let disk = first.disks.first().expect("至少一个分区");
    assert!(disk.total_bytes > 0, "{disk:?}");
    // 采集完成时的 Agent 时间：控制面按它记下这份快照的时间（ADR 0018），不能是 0。
    assert!(first.agent_time_unix_ms > 0, "{first:?}");
    assert!(first.monotonic_ms > 0, "{first:?}");

    // 按 Welcome 的间隔接着报：等到第二份（Agent 按 1 秒采，等待的上限是 20 秒）。
    cp.wait_for("a second host snapshot", |all| {
        (snapshots_in(all, 0).len() >= 2).then_some(())
    })
    .await;
}

#[tokio::test]
async fn the_snapshots_stop_when_the_session_ends() {
    let (cp, agent) = start().await;
    cp.wait_for("a host snapshot", |all| {
        (!snapshots_in(all, 0).is_empty()).then_some(())
    })
    .await;

    cp.end_session();
    // 断开前发出、还在路上的那一条先落地：基线从这里开始算。
    #[allow(clippy::disallowed_methods)] // 等路上那条落地
    tokio::time::sleep(SETTLE).await;
    let before = snapshots_in(&cp.received_with_session(), 0).len();
    // 会话断了就停采：这段时间里够采两轮，旧会话不该再有快照。
    #[allow(clippy::disallowed_methods)] // 等两个上报间隔，看这段时间里有没有新快照
    tokio::time::sleep(AFTER_ENDING).await;
    assert_eq!(
        snapshots_in(&cp.received_with_session(), 0).len(),
        before,
        "会话结束后还在上报"
    );
    // 断线只结束这次连接：Agent 自己照常活着（重连之后从头再开始）。
    let pid = agent.child.id().expect("Agent 还在跑");
    assert!(alive(pid), "会话结束后 Agent 退出了");
}

/// 一份快照里 `task_id` 那个任务的占用。
fn usage_of(snapshot: &HostSnapshot, task_id: &str) -> Option<HostTaskUsage> {
    snapshot
        .tasks
        .iter()
        .find(|usage| usage.task_id == task_id)
        .cloned()
}

#[tokio::test]
async fn a_running_task_reports_its_process_tree_and_leaves_when_it_ends() {
    let (cp, _agent) = start().await;
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pids");
    // 桩节点自己再起一个子进程、两个一起等：这个任务的进程树里至少两个进程。
    cp.assign(stub_task(
        "task-usage",
        "process_tree",
        json!({ "pid_file": pid_file, "seconds": 3600.0 }),
    ))
    .await;
    let pids: Vec<u32> = wait_for_file(&pid_file)
        .await
        .split_whitespace()
        .map(|pid| pid.parse().unwrap())
        .collect();

    // 第一份带它的快照：第一次见到这个任务，进程数和内存已经有了，CPU 还没有差值。
    let first = cp
        .wait_for("第一份带任务占用的快照", |all| {
            snapshots_in(all, 0)
                .iter()
                .find_map(|snapshot| usage_of(snapshot, "task-usage"))
        })
        .await;
    assert_eq!(first.attempt, 1, "{first:?}");
    assert!(first.rss_bytes > 0, "{first:?}");
    assert_eq!(
        first.cpu_percent, None,
        "第一次见到这个任务没有差值：{first:?}"
    );

    // 桩节点起了子进程之后（pid 文件已经写好）：进程树里至少两个进程，CPU 也有了。
    let running = cp
        .wait_for("两个进程、带 CPU 的任务占用", |all| {
            snapshots_in(all, 0)
                .iter()
                .filter_map(|snapshot| usage_of(snapshot, "task-usage"))
                .find(|usage| usage.processes >= 2 && usage.cpu_percent.is_some())
        })
        .await;
    assert!(
        running.processes >= 2,
        "执行器和桩节点的子进程都在树里：{running:?}"
    );
    assert!(running.rss_bytes > 0, "{running:?}");
    let percent = running.cpu_percent.expect("有 CPU");
    assert!(percent >= 0.0, "{running:?}");

    // 任务结束之后不再有它。收尾的那一刻正在采的那份可能还带着它，所以看之后连续三份。
    cp.send(server_message::Body::Cancel(CancelTask {
        task_id: "task-usage".into(),
        attempt: 1,
        force: false,
    }))
    .await;
    let (result, _) = cp.result("task-usage").await;
    assert_eq!(result.status(), TaskStatus::Cancelled, "{result:?}");
    assert_all_gone(&pids).await;
    cp.wait_for("任务结束后不再有它的占用", |all| {
        let clean = snapshots_in(all, 0)
            .iter()
            .rev()
            .take_while(|snapshot| usage_of(snapshot, "task-usage").is_none())
            .count();
        (clean >= 3).then_some(())
    })
    .await;
}

#[tokio::test]
async fn a_reconnect_starts_a_fresh_snapshot_session() {
    let (cp, _agent) = start().await;
    cp.wait_for("第一份快照", |all| {
        (!snapshots_in(all, 0).is_empty()).then_some(())
    })
    .await;

    // 断开：旧连接留在队列里的快照没有意义，新会话不能把它们当成自己的发出去。
    cp.end_session();
    cp.hello(1).await;
    let first = cp
        .wait_for("新会话的第一份快照", |all| {
            snapshots_in(all, 1).into_iter().next()
        })
        .await;

    let old_last = snapshots_in(&cp.received_with_session(), 0)
        .last()
        .expect("旧会话的快照")
        .agent_time_unix_ms;
    assert!(
        first.agent_time_unix_ms > old_last,
        "新会话的第一份快照要重新采（{} 不大于旧会话最后的 {old_last}）",
        first.agent_time_unix_ms
    );

    // 新会话的第一份快照在它的 Hello 之后，和刚连上时一样。
    let received = cp.received_with_session();
    let hello = received
        .iter()
        .position(|r| {
            r.session == 1 && matches!(&r.message.body, Some(agent_message::Body::Hello(_)))
        })
        .expect("第二个 Hello");
    let snapshot = received
        .iter()
        .position(|r| {
            r.session == 1 && matches!(&r.message.body, Some(agent_message::Body::HostSnapshot(_)))
        })
        .expect("新会话的快照");
    assert!(hello < snapshot, "新会话的快照发在它的 Hello 之前");
}
