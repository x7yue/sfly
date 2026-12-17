#![cfg(test)]

use crate::proto::{
    ActionSummary, AgentMessage, LogBatch, LogLevel, LogLine, LogSource, MetricBatch, MetricPoint,
    TelemetryAck, TelemetryStreams, agent_message,
};

use super::channel::telemetry_with_metric_entries;
use super::*;

fn log_message(task_id: &str, attempt: u32, seq: u64) -> AgentMessage {
    AgentMessage {
        body: Some(agent_message::Body::Logs(LogBatch {
            task_id: task_id.into(),
            attempt,
            lines: vec![LogLine {
                seq,
                time_unix_ms: 1,
                monotonic_ms: 1,
                source: LogSource::Stdout.into(),
                level: LogLevel::Info.into(),
                text: "line".into(),
                ..Default::default()
            }],
        })),
    }
}

fn summary(task_id: &str, attempt: u32) -> ActionSummary {
    ActionSummary {
        task_id: task_id.into(),
        attempt,
        event_json: "{}".into(),
        seq: 0,
    }
}

fn metric_batch(task_id: &str, attempt: u32, points: usize) -> MetricBatch {
    MetricBatch {
        task_id: task_id.into(),
        attempt,
        seq: 0,
        points: (0..points)
            .map(|i| MetricPoint {
                name: "m".into(),
                time_unix_s: i as i64,
                value: 0.0,
                min: 0.0,
                max: 0.0,
                labels: Default::default(),
                monotonic_ms: 0,
            })
            .collect(),
        dropped_points: 0,
    }
}

fn ack_with(task_id: &str, attempt: u32, logs: u64) -> TelemetryAck {
    TelemetryAck {
        streams: vec![TelemetryStreams {
            task_id: task_id.into(),
            attempt,
            logs,
            metrics: 0,
            actions: 0,
            summary: 0,
        }],
    }
}

fn ack(task_id: &str, attempt: u32) -> TelemetryAck {
    TelemetryAck {
        streams: vec![TelemetryStreams {
            task_id: task_id.into(),
            attempt,
            logs: u64::MAX,
            metrics: u64::MAX,
            actions: u64::MAX,
            summary: u64::MAX,
        }],
    }
}

async fn take(rx: &mut TelemetryReceiver) -> AgentMessage {
    let message = rx.next().await.expect("message").into_message();
    rx.sent();
    message
}

/// 任务结束后，引用都释放了，三张表（以及其余按任务累积的表）不随任务数增长。
#[tokio::test]
async fn tables_do_not_grow_with_finished_tasks() {
    let (tx, mut rx) = telemetry(1 << 20, 1000);
    rx.connected(true);
    for i in 0..50 {
        let task_id = format!("task-{i}");
        tx.send(log_message(&task_id, 1, 1));
        tx.send_action_summary(summary(&task_id, 1));
        tx.send_metrics(metric_batch(&task_id, 1, 2));
        for _ in 0..3 {
            take(&mut rx).await;
        }
        rx.acked(&ack(&task_id, 1));
        rx.task_ended(&task_id, 1);
    }
    let tables = rx.table_sizes();
    assert_eq!(tables, (0, 0, 0, 0, 0), "任务结束后表里不留键");
}

/// 任务结束时缓冲里还有没被确认的条目：水位和序号要留到条目被确认释放之后才删。
#[tokio::test]
async fn tables_stay_until_pending_entries_are_confirmed() {
    let (tx, mut rx) = telemetry(1 << 20, 1000);
    rx.connected(true);
    // 先确认一条，让水位表里有这个任务；之后未确认的条目还在任务结束后留着。
    tx.send(log_message("task", 1, 1));
    take(&mut rx).await;
    rx.acked(&ack_with("task", 1, 1));
    assert_eq!(rx.table_sizes().0, 1);

    tx.send(log_message("task", 1, 2));
    tx.send_action_summary(summary("task", 1));
    tx.send_metrics(metric_batch("task", 1, 1));
    for _ in 0..3 {
        take(&mut rx).await;
    }
    rx.task_ended("task", 1);
    let (watermarks, summary_seq, _, metric_entries, seqs) = rx.table_sizes();
    assert_eq!(
        watermarks, 1,
        "没确认之前水位不能删，否则重放会被当成已确认"
    );
    assert_eq!(
        summary_seq, 1,
        "没确认之前摘要序号不能删，否则新摘要会复用序号"
    );
    assert_eq!(metric_entries, 1, "占位条目等确认释放之前还占着");
    assert_eq!(seqs, 1, "指标还有没确认的批次，序号不能删");

    rx.acked(&ack("task", 1));
    let tables = rx.table_sizes();
    assert_eq!(tables, (0, 0, 0, 0, 0), "确认释放之后再删");
}

/// 删表之后新任务从 1 开始，旧任务不会重用旧序号；同一任务排队期间序号递增。
#[tokio::test]
async fn sequence_starts_at_one_for_new_tasks_and_never_reuses_old_ones() {
    let (tx, mut rx) = telemetry(1 << 20, 1000);
    rx.connected(true);
    for _ in 0..5 {
        tx.send_action_summary(summary("old", 1));
        tx.send_metrics(metric_batch("old", 1, 1));
        tx.send(log_message("old", 1, 1));
        for _ in 0..3 {
            take(&mut rx).await;
        }
        rx.acked(&ack("old", 1));
        rx.task_ended("old", 1);
    }
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));

    tx.send_action_summary(summary("new", 1));
    tx.send_metrics(metric_batch("new", 1, 1));
    match take(&mut rx).await.body {
        Some(agent_message::Body::ActionSummary(s)) => assert_eq!(s.seq, 1),
        other => panic!("unexpected: {other:?}"),
    }
    match take(&mut rx).await.body {
        Some(agent_message::Body::Metrics(b)) => assert_eq!(b.seq, 1),
        other => panic!("unexpected: {other:?}"),
    }
    rx.acked(&ack("new", 1));
    rx.task_ended("new", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));

    // 同一任务，前一份没被确认时再排一份：序号递增（不复用）。
    tx.send_action_summary(summary("same", 1));
    match take(&mut rx).await.body {
        Some(agent_message::Body::ActionSummary(s)) => assert_eq!(s.seq, 1),
        other => panic!("unexpected: {other:?}"),
    }
    tx.send_action_summary(summary("same", 1));
    match take(&mut rx).await.body {
        Some(agent_message::Body::ActionSummary(s)) => assert_eq!(s.seq, 2),
        other => panic!("unexpected: {other:?}"),
    }
    rx.acked(&ack("same", 1));
    rx.task_ended("same", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
}

/// 指标占位条目有上界：超限时丢新批次，打一次说明，有空间后再满再打；丢弃的点数计入 dropped_points。
#[tokio::test]
async fn metric_entries_are_bounded_drop_new_count_points_and_warn_once() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 1000, 2);
    rx.connected(true);
    tx.send_metrics(metric_batch("task", 1, 2));
    tx.send_metrics(metric_batch("task", 1, 2));
    assert!(!rx.metric_full());
    assert_eq!(rx.table_sizes().3, 2);

    // 满了：后面三批丢掉，不占条目，只警告一次（状态为 true 直到又有空间）。
    for _ in 0..3 {
        tx.send_metrics(metric_batch("task", 1, 2));
    }
    assert!(rx.metric_full());
    assert_eq!(rx.table_sizes().3, 2, "占位条目不超过上界");

    let first = take(&mut rx).await;
    let second = take(&mut rx).await;
    let mut batches: Vec<MetricBatch> = [first, second]
        .into_iter()
        .filter_map(|m| match m.body {
            Some(agent_message::Body::Metrics(b)) => Some(b),
            _ => None,
        })
        .collect();
    assert_eq!(batches.len(), 2);
    let mut points = 0;
    let mut dropped = 0;
    for b in &mut batches {
        points += b.points.len();
        dropped += b.dropped_points as usize;
    }
    assert_eq!(points, 4, "前两批的点照常送到");
    assert_eq!(dropped, 6, "丢掉的 3 批共 6 个点计入 dropped_points");
    assert_eq!(batches[0].seq, 1);
    assert_eq!(batches[1].seq, 2);
    rx.acked(&ack("task", 1));
    assert_eq!(rx.table_sizes().3, 0, "确认释放后占位条目归零");

    // 有空位之后可以再收，警告状态复位；再满再打一次。
    tx.send_metrics(metric_batch("task", 1, 1));
    assert!(!rx.metric_full(), "接收一批后复位");
    let msg = take(&mut rx).await;
    match msg.body {
        Some(agent_message::Body::Metrics(b)) => {
            assert_eq!(b.seq, 3, "丢弃的批次不占用序号，序号连续")
        }
        other => panic!("unexpected: {other:?}"),
    }
    rx.acked(&ack("task", 1));
    tx.send_metrics(metric_batch("task", 1, 1));
    tx.send_metrics(metric_batch("task", 1, 1));
    tx.send_metrics(metric_batch("task", 1, 1));
    assert!(rx.metric_full(), "再次写满再打一次");
    rx.task_ended("task", 1);
    rx.acked(&ack("task", 1));
    for _ in 0..2 {
        take(&mut rx).await;
    }
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_dropped(), 0, "丢弃计数随表清理");
}
