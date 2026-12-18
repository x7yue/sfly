#![cfg(test)]

use crate::proto::{
    ActionSummary, AgentMessage, LogBatch, LogLevel, LogLine, LogSource, MetricBatch, MetricPoint,
    TelemetryAck, TelemetryStreams, agent_message,
};

use crate::ledger::Ledger;
use crate::main_loop::abandon_task;
use crate::proto::{AssignTask, TaskResult};

use super::channel::{MAX_METRIC_ENTRIES, telemetry_with_metric_entries};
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

fn assign(task_id: &str) -> AssignTask {
    AssignTask {
        task_id: task_id.into(),
        attempt: 1,
        run_id: "run".into(),
        ..Default::default()
    }
}

fn task_result(task_id: &str) -> TaskResult {
    TaskResult {
        task_id: task_id.into(),
        attempt: 1,
        ..Default::default()
    }
}

/// 让台账里的任务走到「结果已发出、等 Ack」。
async fn make_unacked(ledger: &Ledger, task_id: &str) {
    ledger.accept(&assign(task_id)).unwrap();
    ledger.started(task_id, 1);
    ledger.finish(task_result(task_id));
    let sent = ledger.next_result().await;
    assert_eq!((sent.task_id.as_str(), sent.attempt), (task_id, 1));
}

/// Welcome 放弃任务时，只有直接删掉等 Ack 的结果（Unacked）才报告「已清除」。
#[tokio::test]
async fn abandon_reports_only_unacked_results_as_removed() {
    let ledger = Ledger::default();
    assert!(!ledger.abandon("missing", 1));

    ledger.accept(&assign("running")).unwrap();
    ledger.started("running", 1);
    assert!(!ledger.abandon("running", 1), "运行中的任务等它自己结束");

    ledger.accept(&assign("handed")).unwrap();
    ledger.started("handed", 1);
    ledger.finish(task_result("handed"));
    assert!(!ledger.abandon("handed", 1), "已交出还没发出的照常发出");

    ledger.accept(&assign("unacked")).unwrap();
    ledger.started("unacked", 1);
    ledger.finish(task_result("unacked"));
    let first = ledger.next_result().await;
    assert_eq!(first.task_id, "handed");
    let second = ledger.next_result().await;
    assert_eq!(second.task_id, "unacked");
    assert!(ledger.abandon("unacked", 1));
    assert!(!ledger.abandon("unacked", 1), "已经删掉，不会再删一次");
}

/// Welcome 放弃等 Ack 的任务：缓冲里没有它的条目时立即删表；还有未确认条目时等确认释放后删；
/// 删表之后迟到的 Ack 不会把表建回来。
#[tokio::test]
async fn abandoning_an_unacked_task_cleans_telemetry_tables() {
    // 情况一：表里有内容但缓冲里已经没有它的条目（条目都已确认释放）。
    {
        let (tx, mut rx) = telemetry(1 << 20, 1000);
        rx.connected(true);
        let ledger = Ledger::default();
        make_unacked(&ledger, "drained").await;

        tx.send(log_message("drained", 1, 1));
        tx.send_action_summary(summary("drained", 1));
        tx.send_metrics(metric_batch("drained", 1, 1));
        for _ in 0..3 {
            take(&mut rx).await;
        }
        rx.acked(&ack("drained", 1));
        assert_eq!(rx.table_sizes().1, 1, "摘要序号还在表里");
        assert_eq!(rx.table_sizes().4, 1, "指标序号还在表里");

        abandon_task(&ledger, &tx, "drained", 1);
        assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0), "没有条目引用就立即删");

        // 迟到的 Ack 不会重建表。
        rx.acked(&ack("drained", 1));
        assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    }

    // 情况二：还有未确认条目（refs > 0）：先记结束，确认释放后再删。
    {
        let (tx, mut rx) = telemetry(1 << 20, 1000);
        rx.connected(true);
        let ledger = Ledger::default();
        make_unacked(&ledger, "pending").await;

        tx.send(log_message("pending", 1, 1));
        take(&mut rx).await;
        rx.acked(&ack_with("pending", 1, 1));
        tx.send(log_message("pending", 1, 2));
        tx.send_action_summary(summary("pending", 1));
        tx.send_metrics(metric_batch("pending", 1, 1));
        for _ in 0..3 {
            take(&mut rx).await;
        }

        abandon_task(&ledger, &tx, "pending", 1);
        let (watermarks, summary_seq, _, metric_entries, seqs) = rx.table_sizes();
        assert_eq!(watermarks, 1, "未确认条目的水位还没释放");
        assert_eq!(summary_seq, 1);
        assert_eq!(metric_entries, 1);
        assert_eq!(seqs, 1);

        rx.acked(&ack("pending", 1));
        assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0), "确认释放后删表");

        rx.acked(&ack("pending", 1));
        assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0), "迟到 Ack 不重建");
    }
}

/// Running 分支被放弃后仍走 finish / abandoned 路径，task_ended 只生效一次；清理后同 key 的新条目照常保留表。
#[tokio::test]
async fn abandoned_running_task_ends_once_and_new_entries_keep_their_tables() {
    let (tx, mut rx) = telemetry(1 << 20, 1000);
    rx.connected(true);
    let ledger = Ledger::default();
    ledger.accept(&assign("run")).unwrap();
    ledger.started("run", 1);

    tx.send(log_message("run", 1, 1));
    take(&mut rx).await;
    rx.acked(&ack_with("run", 1, 1));
    tx.send(log_message("run", 1, 2));
    tx.send_action_summary(summary("run", 1));
    tx.send_metrics(metric_batch("run", 1, 1));
    for _ in 0..3 {
        take(&mut rx).await;
    }

    // Running：Welcome 放弃只是取消，不通知遥测结束。
    abandon_task(&ledger, &tx, "run", 1);
    let (watermarks, summary_seq, _, metric_entries, seqs) = rx.table_sizes();
    assert_eq!(
        (watermarks, summary_seq, metric_entries, seqs),
        (1, 1, 1, 1)
    );

    // 任务结束走 finish，返回 abandoned：runtime 调一次 task_ended。
    assert!(ledger.finish(task_result("run")));
    tx.task_ended("run", 1);
    assert_eq!(rx.table_sizes().0, 1, "还有未确认条目时保留");

    rx.acked(&ack("run", 1));
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    // 再通知一次没有副作用。
    tx.task_ended("run", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));

    // 同一个 key 后续的新条目不受旧的结束标记影响：确认水位后表照常保留。
    tx.send(log_message("run", 1, 1));
    take(&mut rx).await;
    rx.acked(&ack_with("run", 1, 1));
    assert_eq!(rx.table_sizes().0, 1, "新条目不被误删");
    rx.task_ended("run", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
}

/// 从消息体里取出指标批次，断言它是指标消息。
fn metrics_of(message: AgentMessage) -> MetricBatch {
    match message.body {
        Some(agent_message::Body::Metrics(b)) => b,
        other => panic!("unexpected: {other:?}"),
    }
}

/// #1382 回归：小点数上限 + 多任务 / 多 attempt 把批次整个丢空时，每个占位仍按自己的 (任务, 尝试, 序号)
/// 拿到那一次 push 的槽位：有点数就发点，没点数但有 dropped 就发空批次带 dropped，都没有就跳过；
/// 不会把别的任务的批次错配到这个占位上（旧实现会取到最先入队的批次，触发占位键与批次不一致）。
#[tokio::test]
async fn metric_placeholders_get_their_own_batches_across_tasks_and_attempts() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 2, 10);
    rx.connected(true);
    tx.send_metrics(metric_batch("a", 1, 2)); // a@1#1，被后面的超限丢空
    tx.send_metrics(metric_batch("a", 1, 2)); // a@1#2，被丢空
    tx.send_metrics(metric_batch("a", 2, 2)); // a@2#1，被丢空
    tx.send_metrics(metric_batch("b", 1, 2)); // b@1#1，留下 2 个点
    assert_eq!(rx.table_sizes().3, 4, "4 个占位条目");

    let first = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            first.task_id.as_str(),
            first.attempt,
            first.seq,
            first.points.len(),
            first.dropped_points
        ),
        ("a", 1, 1, 0, 4),
        "a@1#1 的三次超限丢弃都归它（它自己的 2 点 + a@1#2 的 2 点）"
    );
    let second = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            second.task_id.as_str(),
            second.attempt,
            second.seq,
            second.points.len(),
            second.dropped_points
        ),
        ("a", 2, 1, 0, 2),
        "a@1#2 既没点数也没 dropped，被跳过；下一条是 a@2#1 带自己的丢弃计数"
    );
    let third = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            third.task_id.as_str(),
            third.attempt,
            third.seq,
            third.points.len(),
            third.dropped_points
        ),
        ("b", 1, 1, 2, 0),
        "b@1#1 拿到自己的批次，没有被分配给 a 的占位"
    );

    rx.acked(&ack("a", 1));
    rx.acked(&ack("a", 2));
    rx.acked(&ack("b", 1));
    rx.task_ended("a", 1);
    rx.task_ended("a", 2);
    rx.task_ended("b", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0), "任务结束后表清空");
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 0, "丢弃的点都被各自的占位带走了");
}

/// #1382：缓冲满时被拒收（refused）的点数不占序号，等同一任务下一批被接收时随它上报。
#[tokio::test]
async fn refused_points_are_carried_by_the_next_accepted_batch() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 1000, 1);
    rx.connected(true);
    tx.send_metrics(metric_batch("task", 1, 2)); // seq1，占满 1 个条目
    let first = metrics_of(take(&mut rx).await);
    assert_eq!((first.seq, first.points.len()), (1, 2));

    // 条目还没确认释放：新批次被拒收，点数记进 refused，不分配序号。
    tx.send_metrics(metric_batch("task", 1, 2));
    assert!(rx.metric_full());
    assert_eq!(rx.table_sizes().3, 1);

    rx.acked(&ack("task", 1)); // 释放后有一个空位
    assert_eq!(rx.table_sizes().3, 0);
    tx.send_metrics(metric_batch("task", 1, 2));
    assert!(!rx.metric_full(), "接收一批后警告状态复位");
    let second = metrics_of(take(&mut rx).await);
    assert_eq!(
        (second.seq, second.points.len(), second.dropped_points),
        (2, 2, 2),
        "序号连续，被拒收的 2 个点随下一批带上"
    );

    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 0, "已经被批次带走的不计入 discarded");
}

/// #1382：任务结束时还有在途批次，期间被拒收的点数无条件并进 dropped；在途批次确认释放、表清理时
/// 没有占位条目能带走它，计入 discarded。
#[tokio::test]
async fn refused_points_are_discarded_when_the_task_ends_with_an_unacked_batch() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 1000, 1);
    rx.connected(true);
    tx.send_metrics(metric_batch("task", 1, 2));
    let first = metrics_of(take(&mut rx).await);
    assert_eq!((first.seq, first.points.len()), (1, 2));
    // 在途（未确认释放）占满条目：新批次被拒收，点数进 refused。
    tx.send_metrics(metric_batch("task", 1, 2));
    assert!(rx.metric_full());
    assert_eq!(rx.metric_dropped(), 0, "refused 还没进 dropped 表");

    // 任务结束：refused 并入 dropped；条目还没释放，表先留着。
    rx.task_ended("task", 1);
    assert_eq!(rx.metric_dropped(), 1, "dropped 表里有这个任务");
    assert_eq!(rx.table_sizes().3, 1, "未确认的条目还在");

    // 确认释放：在途批次的点数归还预算，表清理，剩下的 2 点计入 discarded。
    rx.acked(&ack("task", 1));
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 2);

    // 迟到 / 重复的 Ack 不会重建表，也不会重复计 discarded。
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_discarded(), 2);
}

/// #1382：条目上限是所有任务 / 尝试共用的；被拒收（refused）和被丢点（dropped）分别归各自的任务，
/// 新空位被同一任务新批次拿到时带上它自己的 refused，任务结束仍没带走的计入 discarded。
#[tokio::test]
async fn metric_entry_limit_is_shared_across_tasks_and_attempts() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 1000, 2);
    rx.connected(true);
    tx.send_metrics(metric_batch("task-a", 1, 1)); // 接收 seq1
    tx.send_metrics(metric_batch("task-b", 1, 1)); // 接收 seq1，条目满
    assert!(!rx.metric_full());
    assert_eq!(rx.table_sizes().3, 2);
    tx.send_metrics(metric_batch("task-a", 2, 2)); // 拒收：refused[a@2] = 2
    assert!(rx.metric_full());
    tx.send_metrics(metric_batch("task-b", 1, 1)); // task-b 有排队批次：并入 dropped[b@1] = 1
    tx.send_metrics(metric_batch("task-c", 1, 1)); // 拒收：refused[c@1] = 1
    assert_eq!(rx.table_sizes().3, 2, "被拒收的批次不占条目");
    assert_eq!(rx.metric_dropped(), 1, "只有 task-b 的 dropped 进了表");

    let first = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            first.task_id.as_str(),
            first.attempt,
            first.seq,
            first.points.len(),
            first.dropped_points
        ),
        ("task-a", 1, 1, 1, 0),
        "别的任务的 dropped 不会并到这一批上"
    );
    rx.acked(&ack("task-a", 1));
    assert_eq!(rx.table_sizes().3, 1, "确认释放腾出一个条目");

    // 空位被 task-a 的新尝试拿到：分配序号 1，并带上它之前被拒收的 2 点。
    tx.send_metrics(metric_batch("task-a", 2, 2));
    assert!(!rx.metric_full());
    assert_eq!(rx.table_sizes().3, 2);

    let second = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            second.task_id.as_str(),
            second.attempt,
            second.seq,
            second.points.len(),
            second.dropped_points
        ),
        ("task-b", 1, 1, 1, 1),
        "task-b 的批次带上自己的 dropped"
    );
    let third = metrics_of(take(&mut rx).await);
    assert_eq!(
        (
            third.task_id.as_str(),
            third.attempt,
            third.seq,
            third.points.len(),
            third.dropped_points
        ),
        ("task-a", 2, 1, 2, 2),
        "新尝试的批次带上之前被拒收的 2 点"
    );

    // task-c 没有占位条目，结束时 refused 并入 dropped 再计入 discarded。
    rx.task_ended("task-c", 1);
    assert_eq!(rx.metric_discarded(), 1, "task-c 的 1 点没有占位带走");
    assert_eq!(rx.table_sizes().3, 2, "task-c 没在缓冲里留条目");

    rx.acked(&ack("task-b", 1));
    rx.acked(&ack("task-a", 2));
    rx.task_ended("task-a", 1);
    rx.task_ended("task-b", 1);
    rx.task_ended("task-a", 2);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 1);
}

/// #1382：点数上限小的时候被丢空的槽位对应的占位会被跳过：跳过时条目计数和条目额度照样释放、
/// 序号不跳号，预算归还后新批次重新被接收；没有拉走的 dropped 计入 discarded 而不是消失。
#[tokio::test]
async fn skipped_metric_placeholders_release_their_entry_count_and_quota() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 1, 3);
    rx.connected(true);
    for _ in 0..3 {
        tx.send_metrics(metric_batch("task", 1, 1));
    }
    assert_eq!(rx.table_sizes().3, 3);

    let first = metrics_of(take(&mut rx).await);
    assert_eq!(
        (first.seq, first.points.len(), first.dropped_points),
        (1, 0, 2),
        "seq1 的点被后来的批次挤掉：发空批次带 dropped"
    );
    let second = metrics_of(take(&mut rx).await);
    assert_eq!(
        (second.seq, second.points.len(), second.dropped_points),
        (3, 1, 0),
        "seq2 的槽位被丢空且没有 dropped，占位跳过；seq3 拿到最新的点"
    );

    rx.acked(&ack("task", 1));
    assert_eq!(rx.table_sizes().3, 0, "跳过的占位也释放了条目计数");
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 0, "丢弃点数已被 seq1 带走");

    // 预算归还：再发 1 点放得下，序号接着 4 往后排。
    tx.send_metrics(metric_batch("task", 1, 1));
    assert!(!rx.metric_full());
    let fourth = metrics_of(take(&mut rx).await);
    assert_eq!(
        (fourth.seq, fourth.points.len(), fourth.dropped_points),
        (4, 1, 0)
    );
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_discarded(), 0);
}

/// #1382（第 2 项）：已经成形（取走但未确认释放）的批次点数仍计入点数预算：它占着上限时新排队批次
/// 会被丢点；确认释放归还预算后新批次恢复正常。
#[tokio::test]
async fn formed_batches_keep_occupying_the_point_budget_until_released() {
    let (tx, mut rx) = telemetry_with_metric_entries(1 << 20, 2, 10);
    rx.connected(true);
    tx.send_metrics(metric_batch("task", 1, 2)); // seq1，占满 2 点
    let first = metrics_of(take(&mut rx).await);
    assert_eq!(
        (first.seq, first.points.len(), first.dropped_points),
        (1, 2, 0)
    );

    // seq1 在途（未确认释放）仍占着 2 点预算：新批次入队即超限，自己的点被丢空。
    tx.send_metrics(metric_batch("task", 1, 2));
    let second = metrics_of(take(&mut rx).await);
    assert_eq!(
        (second.seq, second.points.len(), second.dropped_points),
        (2, 0, 2),
        "在途批次不可变，新批次自己的点被丢掉"
    );
    assert_eq!(
        (first.seq, first.points.len()),
        (1, 2),
        "已成形（已交给传输层）的批次不受影响"
    );

    // 确认释放：两个条目的点数都归还（seq1 的 2 点 + seq2 空的 0 点），预算清空。
    rx.acked(&ack("task", 1));
    assert_eq!(rx.table_sizes().3, 0);
    tx.send_metrics(metric_batch("task", 1, 2));
    let third = metrics_of(take(&mut rx).await);
    assert_eq!(
        (third.seq, third.points.len(), third.dropped_points),
        (3, 2, 0),
        "释放归还预算后新批次放得下"
    );
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_dropped(), 0);
    assert_eq!(rx.metric_discarded(), 0);
}

/// #1382：表清理之后迟到或重复的 TelemetryAck 不重建表，同一任务的新批次序号从 1 重新开始。
#[tokio::test]
async fn late_or_duplicate_acks_after_cleanup_do_not_rebuild_tables() {
    let (tx, mut rx) = telemetry(1 << 20, 1000);
    rx.connected(true);
    tx.send_metrics(metric_batch("task", 1, 1));
    let first = metrics_of(take(&mut rx).await);
    assert_eq!((first.seq, first.points.len()), (1, 1));
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));

    // 迟到和重复的 Ack（含水位为 0 的）都不重建表。
    rx.acked(&ack("task", 1));
    rx.acked(&ack_with("task", 1, 0));
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));

    // 清理之后同一个键的序号重新从 1 开始。
    tx.send_metrics(metric_batch("task", 1, 1));
    let again = metrics_of(take(&mut rx).await);
    assert_eq!((again.seq, again.points.len()), (1, 1));
    rx.acked(&ack("task", 1));
    rx.task_ended("task", 1);
    assert_eq!(rx.table_sizes(), (0, 0, 0, 0, 0));
    assert_eq!(rx.metric_discarded(), 0);
}

/// #1382（第 4 项）：默认条目上限 [`MAX_METRIC_ENTRIES`] 的边界：第 4096 个批次被接收，
/// 第 4097 个被拒（点数计入第一个批次的 dropped_points）；释放一个条目后又可以接收。
#[tokio::test]
async fn default_metric_entry_limit_accepts_4096_and_rejects_the_4097th() {
    let (tx, mut rx) = telemetry(1 << 20, 100_000);
    rx.connected(true);
    for _ in 0..MAX_METRIC_ENTRIES {
        tx.send_metrics(metric_batch("task", 1, 1));
    }
    assert_eq!(MAX_METRIC_ENTRIES, 4096);
    assert!(!rx.metric_full());
    assert_eq!(rx.table_sizes().3, MAX_METRIC_ENTRIES, "第 4096 个被接收");

    tx.send_metrics(metric_batch("task", 1, 1));
    assert!(rx.metric_full(), "第 4097 个被拒");
    assert_eq!(rx.table_sizes().3, MAX_METRIC_ENTRIES, "条目数不变");

    let first = metrics_of(take(&mut rx).await);
    assert_eq!(
        (first.seq, first.points.len(), first.dropped_points),
        (1, 1, 1),
        "被拒批次的 1 点并进该任务下一批的 dropped_points"
    );

    rx.acked(&ack("task", 1));
    assert_eq!(
        rx.table_sizes().3,
        MAX_METRIC_ENTRIES - 1,
        "确认释放一个条目"
    );

    tx.send_metrics(metric_batch("task", 1, 1));
    assert!(!rx.metric_full(), "释放一个后可以再接收");
    assert_eq!(rx.table_sizes().3, MAX_METRIC_ENTRIES);
}
