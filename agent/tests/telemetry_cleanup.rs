//! 任务结束后遥测表的清理（#1382）：任务结果被 Ack、被 Nack 拒收、或因达到重发上限被放弃之后，
//! 按任务累积的遥测表（日志水位、指标序号与丢弃计数、动作摘要序号及待发条目）跟着清掉——
//! 同一个 task_id（同一个 attempt）再派发时，日志、指标、动作摘要、动作明细的序号都从 1 重新开始；
//! 表清掉之后迟到的或重复的 TelemetryAck 不会把表重建回来，也不会导致旧批次重发；
//! 任务结束时还有没被确认的遥测时，表等确认把缓冲释放干净了才真正删掉。
//!
//! 指标批次用 `metrics` 节点观察（`drip` 节点没有在节点声明里声明 `drip` 指标，SDK 会把它丢掉，
//! 所以 `drip` 只用来观察日志、动作明细和动作摘要这三路）。
#![cfg(unix)]

mod support;

use std::ops::Range;
use std::time::Duration;

use serde_json::{Value, json};
use sfly_agent::proto::{TelemetryAck, TelemetryStreams, agent_message, server_message};
use support::{
    AgentOptions, FakeControlPlane, Received, alive, capture_stderr, spawn_agent, stub_task,
    wait_until,
};

/// 用 `metrics` 节点观察指标批次的任务。
const TASK_METRICS: &str = "task-cleanup-metrics";
/// 用 `drip` 节点观察日志、动作明细和动作摘要的任务。
const TASK_DRIP: &str = "task-cleanup-drip";
/// 只观察指标批次与丢弃计数的任务（延迟清理那条测试）。
const TASK_DEFERRED: &str = "task-cleanup-deferred";

/// 一段已收消息里某个任务的四路遥测：日志行序号、指标批次序号、动作摘要序号、动作明细批次序号（按到达顺序），
/// 以及指标批次里累计上报的丢弃点数。
#[derive(Debug, Default, PartialEq, Eq)]
struct Observed {
    logs: Vec<u64>,
    metrics: Vec<u64>,
    summaries: Vec<u64>,
    actions: Vec<u64>,
    dropped: u64,
}

/// 已收消息 `range` 里属于 `task` 的四路遥测（其它任务的消息忽略）。
fn observed(all: &[Received], range: Range<usize>, task: &str) -> Observed {
    let mut out = Observed::default();
    for r in &all[range] {
        match &r.message.body {
            Some(agent_message::Body::Logs(batch)) if batch.task_id == task => {
                out.logs.extend(batch.lines.iter().map(|line| line.seq));
            }
            Some(agent_message::Body::Metrics(batch)) if batch.task_id == task => {
                out.metrics.push(batch.seq);
                out.dropped += batch.dropped_points;
            }
            Some(agent_message::Body::ActionSummary(batch)) if batch.task_id == task => {
                out.summaries.push(batch.seq);
            }
            Some(agent_message::Body::Actions(batch)) if batch.task_id == task => {
                out.actions.push(batch.seq);
            }
            _ => {}
        }
    }
    out
}

/// 一条新任务的每一路遥测序号都要从 1 起连续（`1..=n`）。表没清掉时指标 / 摘要会接着旧序号，
/// 这里就会对不上。
fn assert_from_one(name: &str, seqs: &[u64]) {
    assert!(!seqs.is_empty(), "{name}一条都没有");
    let expected: Vec<u64> = (1..=seqs.len() as u64).collect();
    assert_eq!(seqs, expected, "{name}的序号应当从 1 起连续");
}

/// 已收消息里属于 `task` 的遥测消息条数（日志 / 指标 / 动作明细 / 动作摘要，不管内容）。
fn telemetry_messages(all: &[Received], task: &str) -> usize {
    all.iter()
        .filter(|r| match &r.message.body {
            Some(agent_message::Body::Logs(b)) => b.task_id == task,
            Some(agent_message::Body::Metrics(b)) => b.task_id == task,
            Some(agent_message::Body::Actions(b)) => b.task_id == task,
            Some(agent_message::Body::ActionSummary(b)) => b.task_id == task,
            _ => false,
        })
        .count()
}

/// `task` 的全部 TaskResult 在 `all` 里的位置（按到达顺序）。
fn result_positions(all: &[Received], task: &str) -> Vec<usize> {
    all.iter()
        .enumerate()
        .filter_map(|(i, r)| match &r.message.body {
            Some(agent_message::Body::Result(res)) if res.task_id == task => Some(i),
            _ => None,
        })
        .collect()
}

/// 等 `task` 至少有 `count` 条结果，返回它们的位置。
async fn wait_results(cp: &FakeControlPlane, task: &str, count: usize) -> Vec<usize> {
    cp.wait_for(&format!("{task} 的第 {count} 条结果"), |all| {
        let positions = result_positions(all, task);
        (positions.len() >= count).then_some(positions)
    })
    .await
}

/// 会话 `session` 上 `task` 的结果条数。
fn results_in_session(all: &[Received], session: usize, task: &str) -> usize {
    all.iter()
        .filter(|r| {
            r.session == session
                && matches!(
                    &r.message.body,
                    Some(agent_message::Body::Result(res)) if res.task_id == task
                )
        })
        .count()
}

/// 同一个连接上的消息按顺序处理：给 `marker` 派一个立刻完成的任务，等它的结果回来，
/// 说明在它之前推给 Agent 的消息（Ack / Nack / TelemetryAck）已经处理完。
async fn marker_barrier(cp: &FakeControlPlane, marker: &str) {
    cp.assign(stub_task(marker, "echo", json!({ "text": "marker" })))
        .await;
    cp.result(marker).await;
}

fn nack(task_id: &str, attempt: u32, reason: &str) -> server_message::Body {
    server_message::Body::Nack(sfly_agent::proto::Nack {
        task_id: task_id.to_string(),
        attempt,
        reason: reason.to_string(),
    })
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

/// 每 `interval` 秒上报一次 `level`（值为序号），共 `n` 次。
fn steady(n: usize, interval: f64) -> Vec<Value> {
    (0..n)
        .flat_map(|i| [json!(["level", i]), json!(interval)])
        .collect()
}

/// 只用来观察四路遥测都齐全并各自从 1 起的辅助断言：日志、动作明细、动作摘要都非空且连续从 1 开始。
fn assert_drip_from_one(prefix: &str, run: &Observed) {
    assert_from_one(&format!("{prefix}的日志"), &run.logs);
    assert_from_one(&format!("{prefix}的动作摘要"), &run.summaries);
    assert_from_one(&format!("{prefix}的动作明细"), &run.actions);
    assert_eq!(run.dropped, 0, "{prefix}没有丢点：{run:?}");
}

/// 派发 `metrics` 节点任务并等它的结果，返回结果的位置。
async fn run_metrics(
    cp: &FakeControlPlane,
    task: &str,
    before: usize,
    steps: Vec<Value>,
) -> Vec<usize> {
    cp.assign(stub_task(task, "metrics", json!({ "steps": steps })))
        .await;
    wait_results(cp, task, before + 1).await
}

/// 派发 `drip` 节点任务并等它的结果，返回结果的位置。
async fn run_drip(
    cp: &FakeControlPlane,
    task: &str,
    before: usize,
    batches: usize,
    interval: f64,
) -> Vec<usize> {
    cp.assign(stub_task(
        task,
        "drip",
        json!({ "batches": batches, "interval": interval }),
    ))
    .await;
    wait_results(cp, task, before + 1).await
}

#[tokio::test]
async fn an_acked_task_clears_its_tables_so_a_redispatch_restarts_from_one() {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    let _agent = spawn_agent(AgentOptions::new(&cp.url, "agent-cleanup-ack"));
    cp.hello(0).await;
    cp.ready().await;

    // —— 指标：第一次派发约 0.75 秒后来一批或两批；结果被自动 Ack。
    let positions = run_metrics(&cp, TASK_METRICS, 0, steady(3, 0.25)).await;
    marker_barrier(&cp, "task-marker-ack-metrics").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..positions[0], TASK_METRICS);
    assert_from_one("第一次派发的指标", &run1.metrics);
    assert_eq!(run1.dropped, 0, "没有丢点：{run1:?}");
    assert_eq!(
        results_in_session(&all, 0, TASK_METRICS),
        1,
        "被 Ack 的结果不重发"
    );

    // —— 日志 / 动作：第一次派发约 3 秒的 drip，结果被自动 Ack。
    let positions = run_drip(&cp, TASK_DRIP, 0, 60, 0.05).await;
    marker_barrier(&cp, "task-marker-ack-drip").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..positions[0], TASK_DRIP);
    assert_drip_from_one("第一次派发的 drip", &run1);

    // —— 同一个 task_id、同一个 attempt 再派发一次：表清掉了，序号从 1 重新开始。
    let positions = run_metrics(&cp, TASK_METRICS, 1, steady(3, 0.25)).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2 = observed(
        &all,
        result_positions(&all, TASK_METRICS)[0] + 1..positions[1],
        TASK_METRICS,
    );
    assert_from_one("再派发的指标", &run2.metrics);
    assert_eq!(run2.dropped, 0, "新任务没有丢点：{run2:?}");

    let positions = run_drip(&cp, TASK_DRIP, 1, 20, 0.05).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2 = observed(
        &all,
        result_positions(&all, TASK_DRIP)[0] + 1..positions[1],
        TASK_DRIP,
    );
    assert_drip_from_one("再派发的 drip", &run2);
}

#[tokio::test]
async fn a_nacked_task_clears_its_tables_so_a_redispatch_restarts_from_one() {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    let _agent = spawn_agent(AgentOptions::new(&cp.url, "agent-cleanup-nack"));
    cp.hello(0).await;
    cp.ready().await;

    // 结果不被自动 Ack：由控制面回 Nack 拒收，清表走的是 Nack 那条路（不是 Ack）。
    cp.stop_acking();

    // —— 指标：第一次派发被拒收。
    let positions = run_metrics(&cp, TASK_METRICS, 0, steady(3, 0.25)).await;
    let (result, first) = cp.result_at(TASK_METRICS).await;
    assert_eq!(first, positions[0]);
    cp.send(nack(
        &result.task_id,
        result.attempt,
        "控制面拒收这条结果（测试）",
    ))
    .await;
    // 等 Nack 处理完（marker 的结果回来）。
    marker_barrier(&cp, "task-marker-nack-metrics").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..first, TASK_METRICS);
    assert_from_one("被拒收那次的指标", &run1.metrics);
    assert_eq!(run1.dropped, 0, "没有丢点：{run1:?}");

    // —— 日志 / 动作：第一次派发被拒收。
    let positions = run_drip(&cp, TASK_DRIP, 0, 60, 0.05).await;
    let (result, first) = cp.result_at(TASK_DRIP).await;
    assert_eq!(first, positions[0]);
    cp.send(nack(
        &result.task_id,
        result.attempt,
        "控制面拒收这条结果（测试）",
    ))
    .await;
    marker_barrier(&cp, "task-marker-nack-drip").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..first, TASK_DRIP);
    assert_drip_from_one("被拒收那次的 drip", &run1);

    // —— 同一个 task_id、同一个 attempt 再派发一次：表清掉了，序号从 1 重新开始。
    let positions = run_metrics(&cp, TASK_METRICS, 1, steady(3, 0.25)).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2 = observed(
        &all,
        result_positions(&all, TASK_METRICS)[0] + 1..positions[1],
        TASK_METRICS,
    );
    assert_from_one("再派发的指标", &run2.metrics);
    assert_eq!(run2.dropped, 0, "新任务没有丢点：{run2:?}");

    let positions = run_drip(&cp, TASK_DRIP, 1, 20, 0.05).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2 = observed(
        &all,
        result_positions(&all, TASK_DRIP)[0] + 1..positions[1],
        TASK_DRIP,
    );
    assert_drip_from_one("再派发的 drip", &run2);
}

#[tokio::test]
async fn a_result_given_up_at_the_send_limit_clears_its_telemetry_tables() {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    let mut options = AgentOptions::new(&cp.url, "agent-cleanup-given-up");
    // 每次连上就算连得稳（撑过 0 毫秒）：重连的退避不翻倍，每次约半秒，10 次重连几秒内走完。
    options.args = vec!["--stable-connection-ms".into(), "0".into()];
    options.pipe_stderr = true;
    let mut agent = spawn_agent(options);
    let stderr = capture_stderr(&mut agent);
    cp.hello(0).await;
    cp.ready().await;

    // 结果一直不被 Ack：重连时台账把它重发，直到达到重发上限（10 次发送）后被放弃。
    // 两个任务同时跑：一个观察指标批次，一个观察日志 / 动作 / 动作摘要。
    cp.stop_acking();
    cp.assign(stub_task(
        TASK_METRICS,
        "metrics",
        json!({ "steps": steady(4, 0.25) }),
    ))
    .await;
    cp.assign(stub_task(
        TASK_DRIP,
        "drip",
        json!({ "batches": 60, "interval": 0.05 }),
    ))
    .await;
    wait_results(&cp, TASK_METRICS, 1).await;
    wait_results(&cp, TASK_DRIP, 1).await;

    // 重连 9 次：第 1 到第 9 次重连各重发一次，累计 10 次发送，每次都落在新会话上。
    for round in 1..=9 {
        cp.end_session();
        cp.hello(round).await;
        for task in [TASK_METRICS, TASK_DRIP] {
            let positions = wait_results(&cp, task, round + 1).await;
            let all = cp.received_with_session();
            assert_eq!(
                all[positions[round]].session, round,
                "第 {round} 次重连后 {task} 重发的结果在新会话上"
            );
        }
    }

    // 第 10 次重连：已经发了 10 次，不再重发，Agent 记下放弃并清表。
    cp.end_session();
    cp.hello(10).await;
    let needles: Vec<String> = [TASK_METRICS, TASK_DRIP]
        .iter()
        .map(|task| format!("result send limit: task {task} attempt 1:"))
        .collect();
    wait_until("标准错误里的两条放弃记录", || {
        let lines = stderr.lock().unwrap();
        needles
            .iter()
            .all(|needle| lines.iter().any(|line| line.contains(needle)))
    })
    .await;
    wait_heartbeats(&cp, 10, 2).await;
    let all = cp.received_with_session();
    for task in [TASK_METRICS, TASK_DRIP] {
        assert_eq!(
            result_positions(&all, task).len(),
            10,
            "{task} 达到上限后不再重发结果"
        );
        assert_eq!(
            results_in_session(&all, 10, task),
            0,
            "第 10 次重连的会话上没有 {task} 的结果"
        );
    }

    // 再重连一次：被放弃的任务不在 Hello 的手上任务里，也不会再重发。
    cp.end_session();
    let hello11 = cp.hello(11).await;
    for task in [TASK_METRICS, TASK_DRIP] {
        assert!(
            hello11.running_tasks.iter().all(|t| t.task_id != task),
            "被放弃的 {task} 不再出现在 Hello 的手上任务里：{:?}",
            hello11.running_tasks
        );
    }
    wait_heartbeats(&cp, 11, 2).await;
    let all = cp.received_with_session();
    for task in [TASK_METRICS, TASK_DRIP] {
        assert_eq!(results_in_session(&all, 11, task), 0);
        let positions = result_positions(&all, task);
        assert_eq!(positions.len(), 10, "被放弃的 {task} 的结果重连后不再重发");
        assert_eq!(positions.last().map(|&i| all[i].session), Some(9));
    }

    // 同一个 task_id、同一个 attempt 再派发一次：表被放弃那条路清掉了，序号从 1 重新开始。
    cp.assign(stub_task(
        TASK_METRICS,
        "metrics",
        json!({ "steps": steady(1, 0.05) }),
    ))
    .await;
    cp.assign(stub_task(
        TASK_DRIP,
        "drip",
        json!({ "batches": 10, "interval": 0.05 }),
    ))
    .await;
    let metrics_positions = wait_results(&cp, TASK_METRICS, 11).await;
    let drip_positions = wait_results(&cp, TASK_DRIP, 11).await;
    wait_heartbeats(&cp, 11, 2).await;
    let all = cp.received_with_session();
    let start = all
        .iter()
        .position(|r| r.session == 11)
        .expect("会话 11 至少有一条消息");
    let run2 = observed(&all, start..metrics_positions[10], TASK_METRICS);
    assert_from_one("再派发的指标", &run2.metrics);
    assert_eq!(run2.dropped, 0, "新任务没有丢点：{run2:?}");
    let run2 = observed(&all, start..drip_positions[10], TASK_DRIP);
    assert_drip_from_one("再派发的 drip", &run2);
}

#[tokio::test]
async fn late_and_duplicate_telemetry_acks_do_not_recreate_deleted_tables() {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    let agent = spawn_agent(AgentOptions::new(&cp.url, "agent-cleanup-late-ack"));
    cp.hello(0).await;
    cp.ready().await;

    // 第一次派发正常确认：结果被 Ack，表清掉。
    let metrics_pos = run_metrics(&cp, TASK_METRICS, 0, steady(3, 0.25)).await;
    marker_barrier(&cp, "task-marker-run1-metrics").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..metrics_pos[0], TASK_METRICS);
    assert_from_one("第一次派发的指标", &run1.metrics);
    assert_eq!(run1.dropped, 0, "没有丢点：{run1:?}");

    let drip_pos = run_drip(&cp, TASK_DRIP, 0, 20, 0.05).await;
    marker_barrier(&cp, "task-marker-run1-drip").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..drip_pos[0], TASK_DRIP);
    assert_drip_from_one("第一次派发的 drip", &run1);

    let all = cp.received_with_session();
    let sent_before = (
        telemetry_messages(&all, TASK_METRICS),
        telemetry_messages(&all, TASK_DRIP),
    );

    // 之后不再自动确认遥测，方便看新派发的批次是否会被迟到确认的水位「盖住」而提前释放。
    cp.stop_acking_telemetry();
    // 迟到的确认：已删除的 (task, attempt=1) 报一个很大的水位；顺带还有从没成功存在过的 attempt 和不认识的任务。
    let late = || TelemetryAck {
        streams: vec![
            TelemetryStreams {
                task_id: TASK_METRICS.into(),
                attempt: 1,
                logs: 100_000,
                metrics: 100_000,
                actions: 100_000,
                summary: 100_000,
            },
            TelemetryStreams {
                task_id: TASK_DRIP.into(),
                attempt: 1,
                logs: 100_000,
                metrics: 100_000,
                actions: 100_000,
                summary: 100_000,
            },
            TelemetryStreams {
                task_id: TASK_METRICS.into(),
                attempt: 2,
                logs: 50,
                metrics: 50,
                actions: 50,
                summary: 50,
            },
            TelemetryStreams {
                task_id: "task-ghost".into(),
                attempt: 1,
                logs: 50,
                metrics: 50,
                actions: 50,
                summary: 50,
            },
        ],
    };
    // 迟到一次、重复一次：Agent 不崩、不重发旧批次。
    for marker in ["task-marker-late", "task-marker-dup"] {
        cp.send(server_message::Body::TelemetryAck(late())).await;
        marker_barrier(&cp, marker).await;
        assert!(
            alive(agent.child.id().expect("Agent 还活着")),
            "收到针对已删除任务的 TelemetryAck 之后 Agent 还活着"
        );
        let all = cp.received_with_session();
        assert_eq!(
            (
                telemetry_messages(&all, TASK_METRICS),
                telemetry_messages(&all, TASK_DRIP)
            ),
            sent_before,
            "迟到的 / 重复的 TelemetryAck 不触发旧批次重发"
        );
    }

    // 同一个 task_id、同一个 attempt 再派发一次（遥测确认仍关着）：序号从 1 重新开始，
    // 发出去的批次都还留在未确认缓冲里。
    let metrics_pos = run_metrics(&cp, TASK_METRICS, 1, steady(3, 0.25)).await;
    let all = cp.received_with_session();
    let run2_metrics = observed(&all, metrics_pos[0] + 1..metrics_pos[1], TASK_METRICS);
    assert_from_one("再派发的指标", &run2_metrics.metrics);
    assert_eq!(run2_metrics.dropped, 0, "新任务没有丢点：{run2_metrics:?}");

    let drip_pos = run_drip(&cp, TASK_DRIP, 1, 20, 0.05).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2_drip = observed(&all, drip_pos[0] + 1..drip_pos[1], TASK_DRIP);
    assert_drip_from_one("再派发的 drip", &run2_drip);

    // 重连之后没被确认的批次原样重放。如果迟到确认给已删除的键重建了水位，新派发的批次在发出时
    // 就会被那个高水位盖住、当场释放，重连后什么都不会重放——这里会等到超时失败。
    cp.end_session();
    cp.hello(1).await;
    let replayed = cp
        .wait_for("会话 1 上原样重放的第二次派发遥测", |all| {
            let start = all.iter().position(|r| r.session == 1)?;
            let metrics = observed(all, start..all.len(), TASK_METRICS);
            let drip = observed(all, start..all.len(), TASK_DRIP);
            (metrics == run2_metrics && drip == run2_drip).then_some((metrics, drip))
        })
        .await;
    assert_eq!(replayed, (run2_metrics, run2_drip));
}

#[tokio::test]
async fn a_task_ended_with_unacked_telemetry_is_cleared_once_the_acks_arrive() {
    let cp = FakeControlPlane::start().await;
    cp.set_heartbeat_interval(Duration::from_millis(200));
    let mut options = AgentOptions::new(&cp.url, "agent-cleanup-deferred");
    // 指标队列只留 1 个点：超出的点被丢弃，丢弃计数随后续批次上报。
    options.args = vec!["--metric-queue-points".into(), "1".into()];
    let _agent = spawn_agent(options);
    cp.hello(0).await;
    cp.ready().await;

    // 遥测都不确认：任务结束时它的指标批次还留在未确认缓冲里（引用不为零），
    // 表只能先记下「已结束」，等确认把缓冲里的引用释放干净才真正删。
    cp.stop_acking_telemetry();
    cp.assign(stub_task(
        TASK_DEFERRED,
        "metrics",
        json!({ "steps": steady(24, 0.25) }),
    ))
    .await;
    let first = wait_results(&cp, TASK_DEFERRED, 1).await;
    // 等结果的 Ack 处理完（marker 的结果回来）：此时任务已经结束，但遥测一条都没确认。
    marker_barrier(&cp, "task-marker-deferred").await;
    let all = cp.received_with_session();
    let run1 = observed(&all, 0..first[0], TASK_DEFERRED);
    assert_from_one("任务结束前的指标批次序号", &run1.metrics);
    assert!(
        run1.dropped > 0,
        "超过队列上限的点被丢弃，丢弃计数随批次带出：{all:?}"
    );

    // 补上确认把缓冲释放掉：引用清零之后表才真正删掉。
    cp.start_acking_telemetry();
    cp.ack_telemetry_now().await;
    marker_barrier(&cp, "task-marker-acked").await;

    // 同一个 task_id、同一个 attempt 再派发一次：只产出一个点的任务，序号从 1 重新开始，丢弃计数归零。
    cp.assign(stub_task(
        TASK_DEFERRED,
        "metrics",
        json!({ "steps": steady(1, 0.05) }),
    ))
    .await;
    let positions = wait_results(&cp, TASK_DEFERRED, 2).await;
    wait_heartbeats(&cp, 0, 2).await;
    let all = cp.received_with_session();
    let run2 = observed(&all, first[0] + 1..positions[1], TASK_DEFERRED);
    assert_from_one("清理后再派发的指标批次序号", &run2.metrics);
    assert_eq!(run2.dropped, 0, "新任务没有丢点：{run2:?}");
}
