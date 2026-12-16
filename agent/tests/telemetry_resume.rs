//! 遥测的「确认才释放」（#1166）：交给传输层不算送达。连接静默中断（对端收下字节、没回确认）之后，
//! 没被确认的日志 / 指标 / 动作明细在重连后重发；确认过的不再重发；旧控制面（Welcome 不带 `telemetry_acks`）
//! 退回「交给传输层就释放」。
//!
//! 静默中断用 [`Proxy`] 造：开关翻开后当前连接收下字节但不再转发，Agent 按保活超时发现并重连。
#![cfg(unix)]

mod support;

use std::time::Duration;

use serde_json::json;
use sfly_agent::proto::agent_message;
use support::{
    AgentOptions, AgentProcess, FakeControlPlane, Proxy, Received, spawn_agent, stub_task,
};

/// 缩短后的保活探测间隔和超时（毫秒），经只给测试用的参数交给 Agent 二进制。
const INTERVAL_MS: &str = "300";
const TIMEOUT_MS: &str = "600";
/// 发现静默中断并重连的等待上界，只防测试挂死。
const RECONNECT_WITHIN: Duration = Duration::from_secs(10);
const TASK: &str = "task-drip";

/// 一个会话上收到的三路遥测序号：日志行号、指标批次序号、动作明细批次序号（按到达顺序）。
#[derive(Debug, Default, PartialEq, Eq)]
struct Streams {
    logs: Vec<u64>,
    metrics: Vec<u64>,
    actions: Vec<u64>,
}

impl Streams {
    fn is_empty(&self) -> bool {
        self.logs.is_empty() && self.metrics.is_empty() && self.actions.is_empty()
    }
}

fn streams(all: &[Received], session: usize) -> Streams {
    let mut out = Streams::default();
    for r in all.iter().filter(|r| r.session == session) {
        match &r.message.body {
            Some(agent_message::Body::Logs(batch)) if batch.task_id == TASK => {
                out.logs.extend(batch.lines.iter().map(|line| line.seq));
            }
            Some(agent_message::Body::Metrics(batch)) if batch.task_id == TASK => {
                out.metrics.push(batch.seq);
            }
            Some(agent_message::Body::Actions(batch)) if batch.task_id == TASK => {
                out.actions.push(batch.seq);
            }
            _ => {}
        }
    }
    out
}

fn heartbeats(all: &[Received], session: usize) -> usize {
    all.iter()
        .filter(|r| {
            r.session == session
                && matches!(r.message.body, Some(agent_message::Body::Heartbeat(_)))
        })
        .count()
}

/// 等这个会话上再过 `more` 条心跳：serve 的 select 循环又跑过几轮，之前推给它的消息已经处理完。
async fn wait_heartbeats(cp: &FakeControlPlane, session: usize, more: usize) {
    let before = heartbeats(&cp.received_with_session(), session);
    cp.wait_for(&format!("会话 {session} 再过 {more} 条心跳"), |all| {
        (heartbeats(all, session) >= before + more).then_some(())
    })
    .await;
}

/// 等这个会话上的遥测不再变化（连续三条心跳之间序号集合一模一样），返回那时的序号集合。
/// 任务已经结束，发完的就都在这里了，接下来的掐断不会再把「还没发出去的」算成重发；
/// 这一路一条都没有时也照样返回（空集合），由用例自己判断该不该有内容。
async fn settle(cp: &FakeControlPlane, session: usize) -> Streams {
    let mut last = streams(&cp.received_with_session(), session);
    for _ in 0..20 {
        wait_heartbeats(cp, session, 3).await;
        let now = streams(&cp.received_with_session(), session);
        if now == last {
            return now;
        }
        last = now;
    }
    panic!("会话 {session} 的遥测一直没有稳定下来：{last:?}");
}

/// 假控制面 + 静默代理 + 真实 Agent，心跳间隔调短。返回 Agent（要留着，drop 即停）。
async fn start(name: &str, legacy_control_plane: bool) -> (FakeControlPlane, Proxy, AgentProcess) {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    if legacy_control_plane {
        cp.omit_telemetry_acks();
    }
    let proxy = Proxy::start(cp.url.trim_start_matches("http://").parse().unwrap()).await;
    let mut options = AgentOptions::new(&proxy.url(), name);
    options.env = vec![
        ("SFLY_KEEPALIVE_INTERVAL_MS", INTERVAL_MS),
        ("SFLY_KEEPALIVE_TIMEOUT_MS", TIMEOUT_MS),
    ];
    let agent = spawn_agent(options);
    cp.hello(0).await;
    cp.ready().await;
    (cp, proxy, agent)
}

/// 跑一个持续产出遥测的 drip 任务，等它的结果。
async fn run_drip(cp: &FakeControlPlane, batches: usize) {
    cp.assign(stub_task(
        TASK,
        "drip",
        json!({ "batches": batches, "interval": 0.05 }),
    ))
    .await;
    cp.result(TASK).await;
}

/// 掐断当前连接，等 Agent 在新连接上再握手。
async fn cut_and_reconnect(cp: &FakeControlPlane, proxy: &Proxy) {
    proxy.go_silent();
    tokio::time::timeout(RECONNECT_WITHIN, cp.hello(1))
        .await
        .expect("Agent 没有发现静默中断的连接并重连");
}

#[tokio::test]
async fn telemetry_sent_but_not_confirmed_is_sent_again_after_a_silent_cut() {
    let (cp, proxy, _agent) = start("agent-ack-resend", false).await;
    // 控制面一时间没有确认（模拟确认还没发出去、连接就断了）：已经发出去的一条都不释放。
    cp.stop_acking_telemetry();
    run_drip(&cp, 12).await;
    let sent = settle(&cp, 0).await;

    cut_and_reconnect(&cp, &proxy).await;
    let replayed = settle(&cp, 1).await;
    assert_eq!(
        replayed.logs, sent.logs,
        "重连后从确认点之后重发：日志一行不少、一行不多"
    );
    assert_eq!(
        replayed.metrics, sent.metrics,
        "指标也重发：序号在入队时定下，重发时不变"
    );
    assert_eq!(replayed.actions, sent.actions, "动作明细也重发");
}

#[tokio::test]
async fn confirmed_telemetry_is_not_sent_again_after_a_silent_cut() {
    let (cp, proxy, _agent) = start("agent-ack-confirmed", false).await;
    run_drip(&cp, 8).await;
    // 结果发出之后遥测已经全部交给传输层；按控制面当前收到的水位补一条累计确认，等它被处理掉。
    let sent = settle(&cp, 0).await;
    cp.ack_telemetry_now().await;
    wait_heartbeats(&cp, 0, 2).await;

    cut_and_reconnect(&cp, &proxy).await;
    wait_heartbeats(&cp, 1, 2).await;
    let replayed = streams(&cp.received_with_session(), 1);
    assert!(!sent.logs.is_empty(), "先得有东西可确认");
    assert!(
        replayed.logs.is_empty(),
        "确认过的日志不再重发：{:?}",
        replayed.logs
    );
    assert!(
        replayed.metrics.is_empty(),
        "确认过的指标不再重发：{:?}",
        replayed.metrics
    );
    assert!(
        replayed.actions.is_empty(),
        "确认过的动作明细不再重发：{:?}",
        replayed.actions
    );
}

/// Welcome 不带 `telemetry_acks`（旧控制面）：退回今天的行为，交给传输层就释放，重连后不重放。
#[tokio::test]
async fn an_old_control_plane_without_the_capability_gets_no_replays() {
    let (cp, proxy, _agent) = start("agent-ack-legacy", true).await;
    run_drip(&cp, 8).await;
    let sent = settle(&cp, 0).await;
    assert!(!sent.logs.is_empty(), "先得有东西可发");

    cut_and_reconnect(&cp, &proxy).await;
    wait_heartbeats(&cp, 1, 2).await;
    let replayed = streams(&cp.received_with_session(), 1);
    assert!(
        replayed.is_empty(),
        "旧控制面不回确认：交给传输层就释放，重连后不重放：{replayed:?}"
    );
}
