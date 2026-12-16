#![cfg(test)]

use std::collections::BTreeMap;

use prost::Message as _;
use tokio::task::JoinHandle;

use crate::metrics::Merger;
use crate::proto::{
    ActionBatch, AgentMessage, LogBatch, LogLevel, LogLine, LogSource, Notification, TelemetryAck,
    TelemetryStreams, action_event, agent_message,
};
use crate::time_jump;

use super::channel::oversize_note;
use super::events::{DropTotal, EVENT_KINDS, EventChunk};
use super::forwarder::{Forwarder, Latest, Throttle};
use super::*;

/// 一个 Forwarder，和一个把它发出的消息一条条收走的任务（相当于连接正常，队列不积压）。
fn forwarder() -> (Forwarder, JoinHandle<Vec<AgentMessage>>) {
    forwarder_with_queue(DEFAULT_TELEMETRY_QUEUE_BYTES)
}

/// 同 [`forwarder`]，遥测队列的上限（字节）自己定。
fn forwarder_with_queue(queue_bytes: usize) -> (Forwarder, JoinHandle<Vec<AgentMessage>>) {
    let (telemetry, mut rx) = telemetry(queue_bytes, 1000);
    let drain = tokio::spawn(async move {
        let mut got = Vec::new();
        while let Some(message) = rx.next().await {
            got.push(message.into_message());
            rx.sent();
        }
        got
    });
    let forwarder = Forwarder {
        task_id: "task".into(),
        attempt: 1,
        telemetry,
        seq: 0,
        actions_seq: 0,
        pending: Vec::new(),
        pending_bytes: 0,
        progress: Latest::default(),
        action_summary: Latest::default(),
        actions: Vec::new(),
        actions_bytes: 0,
        metrics: Merger::default(),
        throttle: Throttle::new(0),
        time_jumps: time_jump::Watch::start(),
        too_long: BTreeMap::new(),
    };
    (forwarder, drain)
}

/// 日志：每行都取最长（一段 [`MAX_LINE_BYTES`] 加上两段上下文）。
fn full_line(i: usize) -> Pending {
    Pending {
        before: "b".repeat(SPLIT_CONTEXT_BYTES),
        after: "c".repeat(SPLIT_CONTEXT_BYTES),
        continues: true,
        time_unix_ms: 1_790_000_000_000,
        monotonic_ms: i as i64,
        source: LogSource::Stdout,
        level: LogLevel::Info,
        text: "a".repeat(MAX_LINE_BYTES),
    }
}

#[tokio::test]
async fn a_thousand_full_log_lines_are_not_dropped_as_one_batch_that_is_too_big() {
    let (mut forwarder, drain) = forwarder();
    // 1000 行 × (64 KiB + 2 × 16 KiB) 约 98 MB：按条数一批发出的话比队列上限（64 MiB）还大，队列是空的时候也整批被丢掉。
    let lines = 1000;
    for i in 0..lines {
        forwarder.lines(vec![full_line(i)]).await;
        tokio::task::yield_now().await;
    }
    forwarder.poll(true);
    drop(forwarder);
    let messages = drain.await.unwrap();
    let batches: Vec<&LogBatch> = messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => Some(batch),
            _ => None,
        })
        .collect();
    let seqs: Vec<u64> = batches
        .iter()
        .flat_map(|b| b.lines.iter().map(|l| l.seq))
        .collect();
    assert_eq!(
        seqs,
        (1..=lines as u64).collect::<Vec<_>>(),
        "每一行都送到了，序号没有缺口"
    );
    // 一批最多是 MAX_BATCH_BYTES 加上最后一行；整体约 98 MB，所以至少几十批
    let one_line = full_line(0).size();
    // 一批攒满 2 MiB 才发：批数不少，也不多（字节数发出之后要清零重新数，不然每一行都发一批）
    let expected = lines * one_line / MAX_BATCH_BYTES;
    assert!(batches.len() >= expected, "{} 批", batches.len());
    assert!(batches.len() <= expected + 2, "{} 批", batches.len());
    for (i, message) in messages.iter().enumerate() {
        assert!(
            message.encoded_len() <= MAX_BATCH_BYTES + 2 * one_line,
            "第 {i} 批 {} 字节",
            message.encoded_len()
        );
    }
}

// SDK 能发出的最长的文字（`sdk/python/src/sfly/actions.py`：比控制面的上限多 `TRANSPORT_MARGIN_CHARS` = 4096 个字符才截断）：
// 名称、字段的键 64 + 4096，字段的值 256 + 4096，失败原因 4096 + 4096 个字符，字段最多 8 个。
const NAME_CHARS: usize = 64 + 4096;
const VALUE_CHARS: usize = 256 + 4096;
const REASON_CHARS: usize = 4096 + 4096;
const FIELDS: usize = 8;

/// 8 个字段，键互不相同、都取最长，值取最长；`ch` 是组成它们的字符。
fn longest_fields(ch: char) -> serde_json::Map<String, serde_json::Value> {
    let one = ch.to_string();
    (0..FIELDS)
        .map(|f| {
            (
                // 开头一个数字让键互不相同，其余取满
                format!("{f}{}", one.repeat(NAME_CHARS - 1)),
                serde_json::Value::String(one.repeat(VALUE_CHARS)),
            )
        })
        .collect()
}

/// 一个动作事件，取 SDK 能发出的最长的：依次是开始（名称、8 个字段）、结束（失败原因、8 个补充的字段）、标记（名称、8 个字段）。
fn longest_action_event(i: usize, ch: char) -> Vec<u8> {
    let one = ch.to_string();
    let common = |kind: &str| {
        serde_json::json!({
            "type": kind,
            "ts": 1_790_000_000_000_i64,
            "mono": i,
            "id": i,
            "parent": i,
            "depth": 0,
            "fields": longest_fields(ch),
        })
    };
    let mut line = match i % 3 {
        0 => common("action_start"),
        1 => common("action_end"),
        _ => common("mark"),
    };
    match i % 3 {
        1 => {
            line["result"] = "failed".into();
            line["reason"] = one.repeat(REASON_CHARS).into();
        }
        _ => line["name"] = one.repeat(NAME_CHARS).into(),
    }
    let mut bytes = serde_json::to_vec(&line).unwrap();
    bytes.push(b'\n');
    bytes
}

/// `events` 个最长的事件（每个字符 `ch.len_utf8()` 个字节）一个个送进来：每个都送到、顺序不变，一批按字节数发出，
/// 没有一批大到被 [`Telemetry::send`] 整批丢掉。
async fn longest_action_events_are_all_sent(ch: char, events: usize) {
    let (mut forwarder, drain) = forwarder();
    for i in 0..events {
        let chunk = EventChunk {
            bytes: longest_action_event(i, ch),
            monotonic_ms: i as i64,
            dropped: Vec::new(),
        };
        forwarder.events(&chunk).await;
        tokio::task::yield_now().await;
    }
    forwarder.poll(true);
    drop(forwarder);
    let messages = drain.await.unwrap();
    let batches: Vec<&ActionBatch> = messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Actions(batch)) => Some(batch),
            _ => None,
        })
        .collect();
    let ids: Vec<(usize, u64)> = batches
        .iter()
        .flat_map(|b| &b.events)
        .map(|e| match &e.kind {
            Some(action_event::Kind::Start(s)) => (0, s.id),
            Some(action_event::Kind::End(x)) => (1, x.id),
            Some(action_event::Kind::Mark(m)) => (2, m.id),
            None => panic!("事件没有内容"),
        })
        .collect();
    assert_eq!(
        ids,
        (0..events).map(|i| (i % 3, i as u64)).collect::<Vec<_>>(),
        "每个事件都送到了，顺序没变"
    );
    let sizes: Vec<usize> = batches
        .iter()
        .flat_map(|b| &b.events)
        .map(|e| e.encoded_len())
        .collect();
    let total: usize = sizes.iter().sum();
    let longest = *sizes.iter().max().unwrap();
    // 一次性发出的话会比队列上限还大（这个用例才说明得了问题）
    assert!(total > DEFAULT_TELEMETRY_QUEUE_BYTES, "{total} 字节");
    // 每一批攒到 MAX_BATCH_BYTES 才发，最后一个事件可以超出：批数既不会少（按条数发出），
    // 也不会多（发出后字节数没有清零的话，每个事件都发一批）
    let n = batches.len();
    assert!(n * (MAX_BATCH_BYTES + longest) >= total, "{n} 批");
    assert!((n - 1) * MAX_BATCH_BYTES <= total, "{n} 批");
    for (i, message) in messages.iter().enumerate() {
        assert!(
            message.encoded_len() <= MAX_BATCH_BYTES + longest + 1024,
            "第 {i} 批 {} 字节",
            message.encoded_len()
        );
    }
}

#[tokio::test]
async fn the_longest_action_events_of_three_byte_characters_are_not_dropped_as_one_batch_that_is_too_big()
 {
    longest_action_events_are_all_sent('名', 400).await;
}

#[tokio::test]
async fn the_longest_action_events_of_four_byte_characters_are_not_dropped_as_one_batch_that_is_too_big()
 {
    longest_action_events_are_all_sent('\u{20000}', 300).await;
}

/// 一个标记事件，名称是 `name_bytes` 个 ASCII 字符（`id` 区分）。
fn mark_event(id: usize, name_bytes: usize) -> Vec<u8> {
    let line = serde_json::json!({
        "type": "mark",
        "id": id,
        "depth": 0,
        "name": "h".repeat(name_bytes),
    });
    let mut bytes = serde_json::to_vec(&line).unwrap();
    bytes.push(b'\n');
    bytes
}

/// 前面 5 个、后面 5 个小事件，中间一个 `huge_bytes` 字节的：每一批里的事件 ID（标记的 ID 就是它是第几个）。
async fn mark_batches_around_a_huge_event(queue_bytes: usize, huge_bytes: usize) -> Vec<Vec<u64>> {
    let (mut forwarder, drain) = forwarder_with_queue(queue_bytes);
    for i in 0..11 {
        let name_bytes = if i == 5 { huge_bytes } else { 10 };
        let chunk = EventChunk {
            bytes: mark_event(i, name_bytes),
            monotonic_ms: i as i64,
            dropped: Vec::new(),
        };
        forwarder.events(&chunk).await;
        tokio::task::yield_now().await;
    }
    forwarder.poll(true);
    drop(forwarder);
    drain
        .await
        .unwrap()
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Actions(batch)) => Some(
                batch
                    .events
                    .iter()
                    .map(|e| match &e.kind {
                        Some(action_event::Kind::Mark(mark)) => mark.id,
                        _ => panic!("不是标记"),
                    })
                    .collect(),
            ),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn an_action_event_bigger_than_a_batch_goes_out_alone_after_the_ones_before_it() {
    // 3 MiB 的一个事件：比一批的字节上限大。前面攒着的 5 个先发出去，它自己一批，后面的接着攒。
    let batches = mark_batches_around_a_huge_event(DEFAULT_TELEMETRY_QUEUE_BYTES, 3 << 20).await;
    assert_eq!(
        batches,
        vec![vec![0, 1, 2, 3, 4], vec![5], vec![6, 7, 8, 9, 10]]
    );
}

#[tokio::test]
async fn an_action_event_bigger_than_the_whole_queue_is_dropped_alone() {
    // 队列上限 4 MiB，事件 5 MiB：什么时候都排不下，只丢它；前面和后面的事件都送到。
    let batches = mark_batches_around_a_huge_event(4 << 20, 5 << 20).await;
    assert_eq!(batches, vec![vec![0, 1, 2, 3, 4], vec![6, 7, 8, 9, 10]]);
}

/// 前面 5 行、后面 5 行，中间一行 `huge_bytes` 字节的：送到的日志行的序号。
async fn log_seqs_around_a_huge_line(queue_bytes: usize, huge_bytes: usize) -> Vec<Vec<u64>> {
    let (mut forwarder, drain) = forwarder_with_queue(queue_bytes);
    for i in 0..11 {
        let mut line = full_line(i);
        line.text = "x".repeat(if i == 5 { huge_bytes } else { 10 });
        line.before.clear();
        line.after.clear();
        forwarder.lines(vec![line]).await;
        tokio::task::yield_now().await;
    }
    forwarder.poll(true);
    drop(forwarder);
    drain
        .await
        .unwrap()
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => {
                Some(batch.lines.iter().map(|l| l.seq).collect())
            }
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_log_line_bigger_than_a_batch_goes_out_alone_after_the_lines_before_it() {
    let batches = log_seqs_around_a_huge_line(DEFAULT_TELEMETRY_QUEUE_BYTES, 3 << 20).await;
    assert_eq!(
        batches,
        vec![vec![1, 2, 3, 4, 5], vec![6], vec![7, 8, 9, 10, 11]]
    );
}

#[tokio::test]
async fn a_log_line_bigger_than_the_whole_queue_is_dropped_alone_and_leaves_a_gap_in_the_sequence()
{
    // 第 6 行（序号 6）被丢掉，控制面按序号看到一个缺口；前后的行都送到。
    let batches = log_seqs_around_a_huge_line(4 << 20, 5 << 20).await;
    assert_eq!(batches, vec![vec![1, 2, 3, 4, 5], vec![7, 8, 9, 10, 11]]);
}

fn log_batch_message(task_id: &str, lines: usize) -> AgentMessage {
    AgentMessage {
        body: Some(agent_message::Body::Logs(LogBatch {
            task_id: task_id.into(),
            attempt: 1,
            lines: (0..lines)
                .map(|i| LogLine {
                    seq: i as u64 + 1,
                    text: "x".repeat(100),
                    ..Default::default()
                })
                .collect(),
        })),
    }
}

/// 控制面回的一条累计确认：`task_id` 这一尝试的日志水位到了第 `logs` 行。
fn ack(task_id: &str, logs: u64) -> TelemetryAck {
    TelemetryAck {
        streams: vec![TelemetryStreams {
            task_id: task_id.into(),
            attempt: 1,
            logs,
            ..Default::default()
        }],
    }
}

/// 比整个队列还大的一条只丢它：不动 `dropping`（队列没有满），队列里已有的和后面的消息照常进出。
/// 去掉 `Telemetry::send` 里专门的那一支，它会落进「队列满了」那一支、把 `dropping` 设成 true，这条用例才红。
#[tokio::test]
async fn an_oversize_message_is_dropped_alone_without_marking_the_queue_as_full() {
    let (telemetry, mut rx) = telemetry(10_000, 1000);
    telemetry.send(log_batch_message("t", 3)); // 排得下的，已经在队列里
    let queued = telemetry.queued();
    assert!(queued > 0);

    telemetry.send(log_batch_message("t", 500)); // 比整个队列（10 000 字节）还大
    assert!(
        !telemetry.dropping(),
        "队列没有满：不能当成「队列满了」，否则下一次真的满了时那条说明被当成已经写过而不写"
    );
    assert_eq!(telemetry.queued(), queued, "队列的用量不变");

    telemetry.send(log_batch_message("t", 2)); // 之后的照常进来
    assert!(telemetry.queued() > queued);
    drop(telemetry);
    let mut got = 0;
    while rx.next().await.is_some() {
        got += 1;
        rx.sent();
    }
    assert_eq!(got, 2, "前后两条都送到，只丢了超大的那一条");
}

/// 队列真的满了时，另一支照旧：`dropping` 为 true（说明只写一次），超大的那一支不碰它。
#[tokio::test]
async fn a_full_queue_still_marks_it_and_an_oversize_one_does_not_clear_it() {
    let (telemetry, _rx) = telemetry(2_000, 1000);
    telemetry.send(log_batch_message("t", 10)); // 约 1.3 KB
    telemetry.send(log_batch_message("t", 10)); // 装不下：队列满了
    assert!(telemetry.dropping());
    telemetry.send(log_batch_message("t", 100)); // 比整个队列还大：只丢它，不改状态
    assert!(telemetry.dropping());
}

/// 交给传输层之后、控制面确认之前，消息仍然算在排队上限里（#1166）：连接断了它会从缓冲里重发，
/// 这段时间它确实占着内存。控制面确认之后才释放。
/// 一次积下很多条再取（#1372）：每取走一条就把已经积下的唤醒令牌排空，令牌不会越积越多。
/// 去掉 `next()` 里的排空，第一次取走时还留着 `count - 1` 枚，断言就红。
#[tokio::test]
async fn taking_a_message_does_not_leave_wake_tokens_behind() {
    let (telemetry, mut rx) = telemetry(1 << 20, 1000);
    let count = 500;
    for _ in 0..count {
        telemetry.send(log_batch_message("t", 10));
    }
    assert_eq!(rx.wake_tokens(), count, "发送端每发一条放一枚令牌");
    let mut got = 0;
    while got < count {
        let outgoing = rx.next().await.expect("一条");
        got += 1;
        rx.sent();
        drop(outgoing);
        assert_eq!(rx.wake_tokens(), 0, "取走第 {got} 条之后令牌已经排空");
    }
    assert_eq!(got, count, "全部取出");
    drop(telemetry);
    assert!(
        rx.next().await.is_none(),
        "取空之后发送端也没了，返回 None 而不是挂住"
    );
}

#[tokio::test]
async fn a_message_counts_until_the_control_plane_confirms_it() {
    let (telemetry, mut rx) = telemetry(10_000, 1000);
    rx.connected(true); // 这条连接上控制面会回确认
    telemetry.send(log_batch_message("t", 10));
    let queued = telemetry.queued();
    assert!(queued > 0);

    let outgoing = rx.next().await.expect("一条");
    let message = outgoing.into_message();
    rx.sent();
    assert_eq!(message.encoded_len(), queued, "记的是这一条消息的大小");
    assert_eq!(
        telemetry.queued(),
        queued,
        "交给传输层之后、确认之前仍然占着排队上限"
    );

    rx.acked(&ack("t", 10));
    assert_eq!(telemetry.queued(), 0, "控制面确认之后释放");
}

/// 一条还没被确认的消息占着上限时，后面的日志批次按「队列满了」丢掉（控制面按序号看到缺口，和断线时是同一套
/// 说法），确认之后又照常收。发出去不等于确认：断开连接时还留在缓冲里，重连后重发。
#[tokio::test]
async fn an_unconfirmed_message_fills_the_queue_until_the_control_plane_confirms_it() {
    let (telemetry, mut rx) = telemetry(2_000, 1000); // 装得下一条，装不下两条
    rx.connected(true);
    telemetry.send(log_batch_message("t", 10)); // 约 1.3 KB
    let outgoing = rx.next().await.expect("一条");
    let waiting_bytes = telemetry.queued();
    assert!(waiting_bytes > 0);
    rx.sent();

    telemetry.send(log_batch_message("t", 10)); // 加上还没确认的那一条就超过上限：丢掉
    assert!(
        telemetry.dropping(),
        "还没确认的那一条占着上限，后面的按「队列满了」丢掉"
    );
    assert_eq!(telemetry.queued(), waiting_bytes, "丢掉的那一条不计");

    drop(outgoing.into_message()); // 传输层发完了，但控制面还没确认
    assert_eq!(telemetry.queued(), waiting_bytes, "发出去不等于确认");

    rx.acked(&ack("t", 10));
    assert_eq!(telemetry.queued(), 0, "确认之后释放");
    telemetry.send(log_batch_message("t", 10));
    assert!(!telemetry.dropping(), "又有地方了");
    assert!(telemetry.queued() > 0);
}

#[test]
fn the_oversize_note_names_the_kind_and_the_task_but_not_the_content() {
    let mut logs = log_batch_message("task-7", 1);
    let Some(agent_message::Body::Logs(batch)) = &mut logs.body else {
        unreachable!()
    };
    batch.lines[0].text = "hunter2-the-secret".into();
    let note = oversize_note(&logs, 5_000_000, 4_000_000);
    assert!(note.contains("log lines"), "{note}");
    assert!(note.contains("task-7"), "{note}");
    assert!(
        note.contains("5000000") && note.contains("4000000"),
        "{note}"
    );
    assert!(!note.contains("hunter2"), "不写内容：{note}");

    let notification = AgentMessage {
        body: Some(agent_message::Body::Notification(Notification {
            task_id: "task-8".into(),
            attempt: 1,
            event_json: "{\"message\":\"hunter2\"}".into(),
        })),
    };
    let note = oversize_note(&notification, 10, 5);
    assert!(
        note.contains("notification") && note.contains("task-8"),
        "{note}"
    );
    assert!(!note.contains("hunter2"), "{note}");

    let actions = AgentMessage {
        body: Some(agent_message::Body::Actions(ActionBatch {
            task_id: "task-9".into(),
            attempt: 1,
            events: Vec::new(),
            seq: 0,
        })),
    };
    let note = oversize_note(&actions, 10, 5);
    assert!(
        note.contains("action details") && note.contains("task-9"),
        "{note}"
    );
}

#[tokio::test]
async fn small_lines_still_go_out_in_batches_of_a_thousand_lines() {
    let (mut forwarder, drain) = forwarder();
    for i in 0..2500 {
        let mut line = full_line(i);
        line.text = "x".into();
        line.before.clear();
        line.after.clear();
        forwarder.lines(vec![line]).await;
    }
    forwarder.poll(true);
    drop(forwarder);
    let sizes: Vec<usize> = drain
        .await
        .unwrap()
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => Some(batch.lines.len()),
            _ => None,
        })
        .collect();
    assert_eq!(sizes, vec![1000, 1000, 500]);
}

/// 任务收尾时先是攒着的行，再是 `drop_totals` 补的几条告警。一批的行数上限对这两段都算数（#1226）：
/// 告警会排在队尾，控制面按上限截的时候正好把它们截掉，用户就看不到「为什么有告警」。
#[tokio::test]
async fn the_closing_warnings_do_not_overrun_a_batch() {
    let (mut forwarder, drain) = forwarder();
    // 差 5 行满一批：这时一批还没满，不发出。
    for i in 0..MAX_BATCH_LINES - 5 {
        let mut line = full_line(i);
        line.text = "x".into();
        line.before.clear();
        line.after.clear();
        forwarder.lines(vec![line]).await;
    }
    // 事件管道里每一种（8 种 + 认不出的那种）都被丢弃过不止一行，收尾时各写一行合计。
    for kind in std::iter::once(None).chain(EVENT_KINDS.iter().map(|(_, kind)| Some(*kind))) {
        forwarder.too_long.insert(
            kind,
            DropTotal {
                lines: 2,
                largest: 70_000,
            },
        );
    }
    forwarder.drop_totals();
    forwarder.poll(true);
    drop(forwarder);
    let messages = drain.await.unwrap();

    let sizes: Vec<usize> = messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => Some(batch.lines.len()),
            _ => None,
        })
        .collect();
    assert!(
        sizes.iter().all(|size| *size <= MAX_BATCH_LINES),
        "每一批都不能超过上限：{sizes:?}"
    );

    let warnings: Vec<&LogLine> = messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => Some(&batch.lines),
            _ => None,
        })
        .flatten()
        .filter(|line| {
            line.source == LogSource::Agent as i32 && line.level == LogLevel::Warn as i32
        })
        .collect();
    assert_eq!(warnings.len(), EVENT_KINDS.len() + 1, "每种丢弃一行合计");
    assert!(
        warnings.iter().all(|line| line.text.contains("超过上限")),
        "都是丢弃合计：{:?}",
        warnings.iter().map(|line| &line.text).collect::<Vec<_>>()
    );

    // 编号在批与批之间连着，收尾这几条也按读到的先后排。
    let seqs: Vec<u64> = messages
        .iter()
        .flat_map(|m| match &m.body {
            Some(agent_message::Body::Logs(batch)) => &batch.lines,
            _ => &[][..],
        })
        .map(|line| line.seq)
        .collect();
    assert_eq!(
        seqs.len(),
        MAX_BATCH_LINES - 5 + EVENT_KINDS.len() + 1,
        "{}",
        seqs.len()
    );
    assert!(
        seqs.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "编号要连着"
    );
}
