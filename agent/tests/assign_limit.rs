//! Agent 对控制面消息大小的限制（#725）。

mod support;

use std::time::Duration;

use prost::Message as _;
use sfly_agent::proto::{AssignTask, ServerMessage, server_message};
use support::{AgentOptions, FakeControlPlane, spawn_agent, stub_task, wait_until};
use tonic::Code;

const LIMIT: usize = 4_194_304;

/// 编码后大小为 `total` 的派发消息。
fn assign_of_size(task_id: &str, total: usize) -> AssignTask {
    let build = |pad: usize| {
        let mut task = stub_task(task_id, "echo", serde_json::json!({}));
        task.inputs_json = format!("{{\"text\":\"x\",\"pad\":\"{}\"}}", "a".repeat(pad));
        task
    };
    let size = |task: &AssignTask| {
        ServerMessage {
            body: Some(server_message::Body::Assign(task.clone())),
        }
        .encoded_len()
    };
    let mut pad = total.saturating_sub(size(&build(0)));
    loop {
        let task = build(pad);
        let have = size(&task);
        if have == total {
            return task;
        }
        pad = (pad + total).saturating_sub(have);
    }
}

#[tokio::test]
async fn a_regular_assign_runs() {
    let cp = FakeControlPlane::start().await;
    let _agent = spawn_agent(AgentOptions::new(&cp.url, "agent-at-limit"));
    cp.hello(0).await;

    cp.assign(assign_of_size("task-at-limit", LIMIT)).await;

    let (result, session) = cp.result("task-at-limit").await;
    assert_eq!(result.task_id, "task-at-limit");
    assert_eq!(session, 0, "没有因为这条消息重连");
}

#[tokio::test]
async fn an_oversized_assign_is_refused_and_the_agent_recovers() {
    let cp = FakeControlPlane::start().await;
    let _agent = spawn_agent(AgentOptions::new(&cp.url, "agent-over-limit"));
    cp.hello(0).await;

    cp.assign(assign_of_size("task-over-limit", LIMIT + 1))
        .await;

    cp.hello(1).await;
    let received = cp.received();
    assert!(
        received.iter().all(|m| !matches!(
            &m.body,
            Some(sfly_agent::proto::agent_message::Body::Result(r)) if r.task_id == "task-over-limit"
        )),
        "超限的派发没有被执行"
    );
}

#[tokio::test]
async fn a_refused_handshake_is_retried() {
    let cp = FakeControlPlane::start().await;
    cp.reject_every_connection(Code::FailedPrecondition, "握手被拒绝");
    let mut options = AgentOptions::new(&cp.url, "agent-failed-precondition");
    options.env = vec![
        ("SFLY_REJECTED_RETRY_MIN_MS", "100"),
        ("SFLY_REJECTED_RETRY_MAX_MS", "400"),
        ("SFLY_REJECTED_RETRY_JITTER", "0"),
    ];
    let mut agent = spawn_agent(options);

    wait_until("3 次被拒绝", || cp.rejection_times().len() >= 3).await;

    assert!(
        agent.child.try_wait().unwrap().is_none(),
        "被拒绝之后 Agent 不退出"
    );
    let times = cp.rejection_times();
    assert!(
        times[1] - times[0] >= Duration::from_millis(100),
        "重试之间有退避：{:?}",
        times[1] - times[0]
    );
}
