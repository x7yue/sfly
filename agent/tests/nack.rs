//! 控制面拒收一条任务结果（#1231）：Agent 收到 Nack 后把它从台账里拿掉，重连后不再重发，也不再把它
//! 报进 Hello 的手上任务。
#![cfg(unix)]

mod support;

use serde_json::json;
use sfly_agent::proto::{Nack, TaskResult, agent_message, server_message};
use support::{AgentOptions, FakeControlPlane, spawn_agent, stub_task};

/// 像控制面拒收一条结果那样回 Nack（#1231）：Agent 收到后不再重发这条结果。
async fn nack(cp: &FakeControlPlane, result: &TaskResult, reason: &str) {
    cp.send(server_message::Body::Nack(Nack {
        task_id: result.task_id.clone(),
        attempt: result.attempt,
        reason: reason.to_string(),
    }))
    .await;
}

/// 假控制面收到的某个任务的全部结果（按到达顺序）。
fn results_of(cp: &FakeControlPlane, task_id: &str) -> Vec<TaskResult> {
    cp.received()
        .into_iter()
        .filter_map(|m| match m.body {
            Some(agent_message::Body::Result(result)) if result.task_id == task_id => Some(result),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_nacked_result_is_not_sent_again_after_reconnecting() {
    let cp = FakeControlPlane::start().await;
    let agent = spawn_agent(AgentOptions::new(&cp.url, "agent-nack"));
    assert!(cp.hello(0).await.running_tasks.is_empty());
    // 结果一直不被 Ack：没有 Nack 时重连会重发（这个测试要证明有了 Nack 就不发）。
    cp.stop_acking();
    cp.assign(stub_task("task-nacked", "echo", json!({ "text": "x" })))
        .await;
    let (result, _) = cp.result("task-nacked").await;
    nack(
        &cp,
        &result,
        "控制面无法保存任务结果：injected write failure",
    )
    .await;

    // 同一个流上的消息按顺序处理：后派的任务出了结果，说明前面的 Nack 已经处理完。
    cp.assign(stub_task("task-marker", "echo", json!({ "text": "y" })))
        .await;
    cp.result("task-marker").await;

    cp.end_session();
    let hello = cp.hello(1).await;
    // 被拒收的 task-nacked 不再报到；task-marker 的结果一直没被 Ack，照旧算手上（重连后要重发）。
    let held: Vec<(&str, u32)> = hello
        .running_tasks
        .iter()
        .map(|task| (task.task_id.as_str(), task.attempt))
        .collect();
    assert_eq!(
        held,
        [("task-marker", 1)],
        "被拒收的任务不再出现在 Hello 的手上任务里，还没 Ack 的照旧报：{:?}",
        hello.running_tasks
    );
    // 重连后先重发没 Ack 的结果：task-marker 会再来一次，task-nacked 不会。
    cp.wait_for("the resend of task-marker", |all| {
        all.iter()
            .filter(|r| matches!(&r.message.body, Some(agent_message::Body::Result(res)) if res.task_id == "task-marker"))
            .nth(1)
            .map(|_| ())
    })
    .await;
    assert_eq!(results_of(&cp, "task-nacked").len(), 1);
    drop(agent);
}
