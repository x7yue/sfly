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
    AckStream, AgentOptions, AgentProcess, FakeControlPlane, Proxy, Received, spawn_agent,
    stub_task,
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
    streams_of(all, session, TASK)
}

/// 同 [`streams`]，任务自己定。
fn streams_of(all: &[Received], session: usize, task: &str) -> Streams {
    let mut out = Streams::default();
    for r in all.iter().filter(|r| r.session == session) {
        match &r.message.body {
            Some(agent_message::Body::Logs(batch)) if batch.task_id == task => {
                out.logs.extend(batch.lines.iter().map(|line| line.seq));
            }
            Some(agent_message::Body::Metrics(batch)) if batch.task_id == task => {
                out.metrics.push(batch.seq);
            }
            Some(agent_message::Body::Actions(batch)) if batch.task_id == task => {
                out.actions.push(batch.seq);
            }
            _ => {}
        }
    }
    out
}

/// 一个会话上收到的 `task` 的遥测批次，按到达顺序：(任务, 尝试, 哪一路, 这一批里最大的序号)。
/// 一条消息对应 Agent 未确认缓冲里的一条条目，到达顺序就是队列顺序。
fn batches_of(all: &[Received], session: usize, task: &str) -> Vec<(String, u32, AckStream, u64)> {
    all.iter()
        .filter(|r| r.session == session)
        .filter_map(|r| match &r.message.body {
            Some(agent_message::Body::Logs(b)) if b.task_id == task => Some((
                b.task_id.clone(),
                b.attempt,
                AckStream::Logs,
                b.lines.iter().map(|line| line.seq).max()?,
            )),
            Some(agent_message::Body::Metrics(b)) if b.task_id == task => {
                Some((b.task_id.clone(), b.attempt, AckStream::Metrics, b.seq))
            }
            Some(agent_message::Body::Actions(b)) if b.task_id == task => {
                Some((b.task_id.clone(), b.attempt, AckStream::Actions, b.seq))
            }
            Some(agent_message::Body::ActionSummary(b)) if b.task_id == task => {
                Some((b.task_id.clone(), b.attempt, AckStream::Summary, b.seq))
            }
            _ => None,
        })
        .collect()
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
    settle_of(cp, session, TASK).await
}

/// 同 [`settle`]，任务自己定。
async fn settle_of(cp: &FakeControlPlane, session: usize, task: &str) -> Streams {
    let mut last = streams_of(&cp.received_with_session(), session, task);
    for _ in 0..20 {
        wait_heartbeats(cp, session, 3).await;
        let now = streams_of(&cp.received_with_session(), session, task);
        if now == last {
            return now;
        }
        last = now;
    }
    panic!("会话 {session} 上任务 {task} 的遥测一直没有稳定下来：{last:?}");
}

/// 假控制面 + 静默代理 + 真实 Agent，心跳间隔调短。返回 Agent（要留着，drop 即停）。
/// `setup` 在 Agent 连上来之前调，用来按会话设控制面的能力位。
async fn spawn(
    name: &str,
    setup: impl FnOnce(&FakeControlPlane),
) -> (FakeControlPlane, Proxy, AgentProcess) {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    setup(&cp);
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

/// 同 [`spawn`]，`legacy_control_plane` 为真时控制面是旧的样子（所有会话都不带 `telemetry_acks`）。
async fn start(name: &str, legacy_control_plane: bool) -> (FakeControlPlane, Proxy, AgentProcess) {
    spawn(name, move |cp| {
        if legacy_control_plane {
            cp.omit_telemetry_acks();
        }
    })
    .await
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
    let (cp, proxy, agent) = start("agent-ack-resend", false).await;
    // 控制面一时间没有确认（模拟确认还没发出去、连接就断了）：已经发出去的一条都不释放。
    cp.stop_acking_telemetry();
    // drip 发完几批之后停在 release_file 上：掐断的那一刻任务还在跑，这几批是真的「在途」——发到了
    // 控制面、没被确认，还留在 Agent 的未确认缓冲里。
    let release = agent.work_dir.path().join("release-drip");
    cp.assign(stub_task(
        TASK,
        "drip",
        json!({ "batches": 24, "interval": 0.05, "release_file": release }),
    ))
    .await;
    let sent = settle(&cp, 0).await;
    assert!(!sent.logs.is_empty(), "先得有在途的东西：{sent:?}");
    assert!(!sent.actions.is_empty(), "动作明细也先发出去过：{sent:?}");

    cut_and_reconnect(&cp, &proxy).await;
    // 放行：任务在重连后的新连接上收尾，没被确认的遥测随结果一起在新连接上重发。
    std::fs::write(&release, "").unwrap();
    cp.result(TASK).await;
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

/// 只确认到一半（#1372）：控制面只处置了队头的前几批，后面的还在 Agent 的未确认缓冲里等。
/// `release()` 正好停在确认的水位，重连从水位 +1 开始重放、总数 = 总批数 − 已确认数。
#[tokio::test]
async fn partially_confirmed_telemetry_replays_from_just_after_the_watermark() {
    let (cp, proxy, _agent) = start("agent-ack-partial", false).await;
    cp.stop_acking_telemetry();
    run_drip(&cp, 12).await;
    let sent = settle(&cp, 0).await;
    assert!(sent.logs.len() >= 8, "12 批得有足够多日志：{sent:?}");
    let batches = batches_of(&cp.received_with_session(), 0, TASK);
    let confirmed = 5;
    assert!(batches.len() > confirmed, "得有没确认的批次：{batches:?}");
    // 前 5 批（按收到的先后）逐路把水位抬上去：ack 只盖住队头这一段。
    for (task, attempt, stream, seq) in batches.iter().take(confirmed) {
        cp.ack_telemetry_through(task, *attempt, *stream, *seq)
            .await;
    }
    wait_heartbeats(&cp, 0, 2).await;

    cut_and_reconnect(&cp, &proxy).await;
    let replayed = settle(&cp, 1).await;

    // 每一路：确认掉的是前 5 批里的那几条，剩下的从水位 +1 开始重放，总数 = 总批数 − 已确认数。
    let watermark = |stream: AckStream| {
        batches
            .iter()
            .take(confirmed)
            .filter(|b| b.2 == stream)
            .map(|b| b.3)
            .max()
    };
    let check =
        |name: &str, sent: &[u64], replayed: &[u64], stream: AckStream| match watermark(stream) {
            Some(watermark) => {
                let confirmed_count = sent.iter().take_while(|&&seq| seq <= watermark).count();
                assert!(
                    confirmed_count > 0,
                    "{name}：确认掉的行数为 0：sent {sent:?}"
                );
                assert_eq!(
                    replayed.len(),
                    sent.len() - confirmed_count,
                    "{name}：重放总数 = 总批数 − 已确认数（已确认 {confirmed_count}，总 {}）",
                    sent.len()
                );
                assert_eq!(
                    replayed.first().copied(),
                    Some(watermark + 1),
                    "{name}：第一条重放的序号就是水位 {watermark} + 1：{replayed:?}"
                );
                assert_eq!(
                    replayed,
                    &sent[confirmed_count..],
                    "{name}：确认过的不再重发，剩下的原样重放：{replayed:?}"
                );
            }
            None => assert_eq!(replayed, sent, "{name}：这一路没确认过，全部重放"),
        };
    check("日志", &sent.logs, &replayed.logs, AckStream::Logs);
    check("指标", &sent.metrics, &replayed.metrics, AckStream::Metrics);
    check(
        "动作明细",
        &sent.actions,
        &replayed.actions,
        AckStream::Actions,
    );
    assert!(watermark(AckStream::Logs).is_some(), "前 5 批里得有日志");
    assert!(!replayed.logs.is_empty(), "得有没确认的日志留下来重放");
}

/// 能力位开→关（#1372）：先按带 `telemetry_acks` 的控制面握手、发了一批没被确认的；重连时 Welcome 不带
/// 能力位，Agent 退回旧控制面的行为——未确认的内容在重放一次之后按「交给传输层就释放」处理，之后不再攒、
/// 再断一次也不再重放。
#[tokio::test]
async fn turning_the_capability_off_falls_back_to_release_on_send() {
    let (cp, proxy, _agent) = spawn("agent-ack-off", |_| {}).await;
    cp.stop_acking_telemetry();
    run_drip(&cp, 8).await;
    let sent = settle(&cp, 0).await;
    assert!(!sent.logs.is_empty(), "先得有没确认的遥测：{sent:?}");
    assert_eq!(
        cp.welcome_telemetry_acks(0),
        Some(true),
        "第一个连接的 Welcome 带能力位"
    );

    // 重连遇上旧控制面：Welcome 不带 telemetry_acks。
    cp.set_telemetry_acks(1, false);
    cut_and_reconnect(&cp, &proxy).await;
    assert_eq!(
        cp.welcome_telemetry_acks(1),
        Some(false),
        "第二个连接的 Welcome 不带能力位"
    );
    let replayed = settle(&cp, 1).await;
    assert_eq!(
        replayed.logs, sent.logs,
        "退回旧行为：没确认的日志重放一次，不丢"
    );
    assert_eq!(replayed.metrics, sent.metrics, "指标重放一次");
    assert_eq!(replayed.actions, sent.actions, "动作明细重放一次");

    // 旧口径释放过了：再断一次重连（还是旧控制面），什么都不重放。
    cp.set_telemetry_acks(2, false);
    cut_and_reconnect(&cp, &proxy).await;
    wait_heartbeats(&cp, 2, 2).await;
    let again = streams(&cp.received_with_session(), 2);
    assert!(again.is_empty(), "退回旧行为之后不再攒着重放：{again:?}");
}

/// 能力位关→开（#1372）：旧控制面握手（Welcome 不带能力位），发完就按「交给传输层就释放」放掉；重连遇上的
/// 控制面带能力位：新连接的水位从 0 重新起算，旧连接上放掉的不重放、也不阻塞，新任务照常确认。
#[tokio::test]
async fn turning_the_capability_on_starts_confirming_from_zero() {
    let (cp, proxy, _agent) = spawn("agent-ack-on", |cp| cp.set_telemetry_acks(0, false)).await;
    assert_eq!(
        cp.welcome_telemetry_acks(0),
        Some(false),
        "第一个连接的 Welcome 不带能力位（旧控制面）"
    );
    run_drip(&cp, 8).await;
    let sent = settle(&cp, 0).await;
    assert!(!sent.logs.is_empty(), "先得有东西可发：{sent:?}");

    // 重连遇上的控制面带能力位。
    cp.set_telemetry_acks(1, true);
    cut_and_reconnect(&cp, &proxy).await;
    assert_eq!(
        cp.welcome_telemetry_acks(1),
        Some(true),
        "第二个连接的 Welcome 带能力位"
    );
    wait_heartbeats(&cp, 1, 2).await;
    let replayed = streams(&cp.received_with_session(), 1);
    assert!(
        replayed.is_empty(),
        "旧连接上已经按「交给传输层就释放」放掉的，新连接不重放：{replayed:?}"
    );

    // 新连接上再来一个任务：序号从这个任务的 1 开始（新连接的水位从 0 起算），确认照常生效、不阻塞。
    let task = "task-drip-on";
    cp.assign(stub_task(
        task,
        "drip",
        json!({ "batches": 4, "interval": 0.05 }),
    ))
    .await;
    cp.result(task).await;
    let fresh = settle_of(&cp, 1, task).await;
    assert!(!fresh.logs.is_empty(), "新连接上照常收到遥测：{fresh:?}");
    assert_eq!(
        fresh.logs.first().copied(),
        Some(1),
        "序号从头开始：{fresh:?}"
    );
    assert_eq!(
        fresh.logs,
        (1..=fresh.logs.len() as u64).collect::<Vec<_>>(),
        "日志序号连续、不被打断：{fresh:?}"
    );

    // 再断一次重连：新连接上确认过的任务不重放——确认照常生效，没有被前面的旧连接拖住。
    cut_and_reconnect(&cp, &proxy).await;
    wait_heartbeats(&cp, 2, 2).await;
    let after = streams_of(&cp.received_with_session(), 2, task);
    assert!(
        after.is_empty(),
        "带能力的连接上确认过的任务，重连后不再重发：{after:?}"
    );
}
