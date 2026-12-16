#![cfg(test)]

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::metrics::Merger;
use crate::proto::{AgentMessage, LogBatch, LogLevel, LogLine, LogSource, agent_message};
use crate::time_jump;

use super::events::{
    DropReason, Dropped, EVENT_HEAD_BYTES, EventChunk, EventKind, read_events, too_long_warning,
};
use super::forwarder::{Forwarder, Latest, Throttle};
use super::*;

/// 一个 Forwarder，和一个把它发出的消息一条条收走的任务。
fn forwarder() -> (Forwarder, JoinHandle<Vec<AgentMessage>>) {
    let (telemetry, mut rx) = telemetry(DEFAULT_TELEMETRY_QUEUE_BYTES, 1000);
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

fn log_event(message: &str) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(&serde_json::json!({
        "type": "log", "ts": 1_700_000_000_000_i64, "level": "warn", "message": message,
    }))
    .unwrap();
    bytes.push(b'\n');
    bytes
}

/// 把这些事件行交给 Forwarder，返回它发出的全部日志批次。
async fn batches_of(chunks: Vec<EventChunk>) -> Vec<LogBatch> {
    let (mut forwarder, drain) = forwarder();
    for chunk in &chunks {
        forwarder.events(chunk).await;
        tokio::task::yield_now().await;
    }
    forwarder.poll(true);
    drop(forwarder);
    drain
        .await
        .unwrap()
        .into_iter()
        .filter_map(|m| match m.body {
            Some(agent_message::Body::Logs(batch)) => Some(batch),
            _ => None,
        })
        .collect()
}

fn chunk(bytes: Vec<u8>) -> EventChunk {
    EventChunk {
        bytes,
        monotonic_ms: 5,
        dropped: Vec::new(),
    }
}

fn lines_of(batches: &[LogBatch]) -> Vec<&LogLine> {
    batches.iter().flat_map(|b| &b.lines).collect()
}

/// 65536 字节处正好落在值的中间。
const VALUE: &str = "FAKE-VALUE-ABCDEFGHIJ";

fn across_the_split() -> String {
    format!("{}{VALUE}{}", "a".repeat(65526), "b".repeat(70000))
}

#[tokio::test]
async fn an_sdk_log_message_over_the_limit_is_split_with_context_like_a_stdout_line() {
    let message = across_the_split();
    let batches = batches_of(vec![chunk(log_event(&message))]).await;
    let lines = lines_of(&batches);
    assert!(lines.len() >= 2, "没有拆开：{} 行", lines.len());
    let joined: String = lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(joined, message);
    assert!(lines.iter().all(|l| l.text.len() <= MAX_LINE_BYTES));
    assert!(lines.iter().all(|l| l.source() == LogSource::Sdk));
    assert!(lines.iter().all(|l| l.level() == LogLevel::Warn));
    // 每一段的时间、读到的单调时钟读数都是这一条消息的
    assert!(lines.iter().all(|l| l.time_unix_ms == 1_700_000_000_000));
    assert!(lines.iter().all(|l| l.monotonic_ms == 5));
    assert!(
        lines.iter().all(|l| !l.text.contains(VALUE)),
        "值被拆在两段里"
    );
    assert_eq!(lines[0].before, "");
    assert_eq!(lines[lines.len() - 1].after, "");
    assert!(format!("{}{}", lines[0].text, lines[0].after).contains(VALUE));
    assert!(format!("{}{}", lines[1].before, lines[1].text).contains(VALUE));
    let seqs: Vec<u64> = lines.iter().map(|l| l.seq).collect();
    assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1));
}

/// 拆法和标准输出的同一行完全一样：同一段文字，从标准输出读和从事件管道读，每一段的文字和上下文都相同。
#[tokio::test]
async fn the_pieces_are_the_same_as_when_the_text_is_one_stdout_line() {
    let message = across_the_split();
    let batches = batches_of(vec![chunk(log_event(&message))]).await;
    let mut from_stdout = Vec::new();
    let mut splitter = LineSplitter::default();
    splitter.push(message.as_bytes(), |line| from_stdout.push(line));
    splitter.finish(|line| from_stdout.push(line));
    let pieces: Vec<(&str, &str, &str)> = lines_of(&batches)
        .iter()
        .map(|l| (l.text.as_str(), l.before.as_str(), l.after.as_str()))
        .collect();
    let expected: Vec<(&str, &str, &str)> = from_stdout
        .iter()
        .map(|l| (l.text.as_str(), l.before.as_str(), l.after.as_str()))
        .collect();
    assert_eq!(pieces, expected);
}

#[tokio::test]
async fn a_message_that_fits_is_one_line_with_no_context_and_keeps_its_newlines() {
    let exactly = "x".repeat(MAX_LINE_BYTES);
    let multi = "第一行\n第二行\r\n第三行\r".to_string();
    let mut bytes = log_event(&exactly);
    bytes.extend(log_event(&multi));
    let batches = batches_of(vec![chunk(bytes)]).await;
    let lines = lines_of(&batches);
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0].text, exactly);
    assert_eq!(
        lines[1].text, multi,
        "一条消息里的换行和行尾的 \\r 原样保留"
    );
    assert!(
        lines
            .iter()
            .all(|l| l.before.is_empty() && l.after.is_empty())
    );
}

/// 超过一段的消息末尾的 `\r` 也原样保留（不像标准输出的行尾那样去掉）。
#[tokio::test]
async fn the_end_of_a_split_message_is_kept_as_written() {
    let message = format!("{}\r", "y".repeat(MAX_LINE_BYTES + 10));
    let batches = batches_of(vec![chunk(log_event(&message))]).await;
    let joined: String = lines_of(&batches).iter().map(|l| l.text.as_str()).collect();
    assert_eq!(joined, message);
}

#[tokio::test]
async fn an_unrecognised_line_over_the_limit_is_split_too() {
    let junk = format!("not json {}", "z".repeat(MAX_LINE_BYTES * 2));
    let mut bytes = junk.clone().into_bytes();
    bytes.push(b'\n');
    let batches = batches_of(vec![chunk(bytes)]).await;
    let lines = lines_of(&batches);
    assert!(lines.len() >= 3, "{} 行", lines.len());
    let joined: String = lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(joined, junk);
    assert!(lines.iter().all(|l| l.source() == LogSource::Sdk));
    assert!(lines.iter().all(|l| l.level() == LogLevel::Info));
    assert!(lines.iter().all(|l| l.text.len() <= MAX_LINE_BYTES));
}

/// 一条几 MiB 的日志拆开之后一批一批发出，每一批不超过 [`MAX_BATCH_BYTES`] 加上最后一条，不攒成一个大批。
#[tokio::test]
async fn a_very_long_message_goes_out_in_batches_of_bounded_size() {
    let message = "m".repeat(6 * 1024 * 1024);
    let batches = batches_of(vec![chunk(log_event(&message))]).await;
    assert!(batches.len() >= 3, "{} 批", batches.len());
    let one_line = MAX_LINE_BYTES + 2 * SPLIT_CONTEXT_BYTES + LOG_LINE_OVERHEAD;
    for batch in &batches {
        let size: usize = batch
            .lines
            .iter()
            .map(|l| l.text.len() + l.before.len() + l.after.len() + LOG_LINE_OVERHEAD)
            .sum();
        assert!(size <= MAX_BATCH_BYTES + one_line, "一批 {size} 字节");
    }
    let joined: usize = lines_of(&batches).iter().map(|l| l.text.len()).sum();
    assert_eq!(joined, message.len());
}

/// 一行被丢弃的记录：超过上限、开头是 `head`。
fn too_long(at: usize, size: u64, head: &[u8]) -> Dropped {
    Dropped {
        at,
        size,
        reason: DropReason::TooLong,
        head: head.to_vec(),
    }
}

const OVER: u64 = MAX_EVENT_LINE_BYTES as u64 + 7;

#[tokio::test]
async fn a_dropped_line_leaves_one_agent_warning_with_its_size_and_nothing_of_its_content() {
    let mut bytes = log_event("before");
    let at = bytes.len();
    bytes.extend(log_event("after"));
    let batches = batches_of(vec![EventChunk {
        bytes,
        monotonic_ms: 9,
        dropped: vec![too_long(at, OVER, br#"{"type": "log", "message": "SECRET"#)],
    }])
    .await;
    let lines = lines_of(&batches);
    // 警告排在被丢弃的行原来所在的地方：前一行之后、后一行之前。
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0].text, "before");
    assert_eq!(lines[2].text, "after");
    assert_eq!(lines[1].source(), LogSource::Agent);
    assert_eq!(lines[1].level(), LogLevel::Warn);
    let warning = &lines[1].text;
    assert!(warning.len() < 300, "警告只写大小：{warning}");
    assert!(
        warning.contains(&OVER.to_string()) && warning.contains(&MAX_EVENT_LINE_BYTES.to_string()),
        "{warning}"
    );
    assert!(!warning.contains("SECRET"), "不写这一行的内容：{warning}");
}

/// 每种事件被丢弃时的警告：认得出种类就写种类和后果；日志才说「拆开写」；认不出种类的不说是日志、也不猜。
#[test]
fn the_warning_for_a_dropped_line_says_what_was_dropped_and_what_follows() {
    let size = OVER;
    let warning = |kind| too_long_warning(kind, size);
    let log = warning(Some(EventKind::Log));
    assert!(log.contains("日志") && log.contains("拆开写"), "{log}");
    let summary = warning(Some(EventKind::ActionSummary));
    assert!(
        summary.contains("动作摘要") && summary.contains("停在之前的一份"),
        "{summary}"
    );
    assert!(
        summary.contains("名称的种类太多") && !summary.contains("拆开写"),
        "{summary}"
    );
    for (kind, name, consequence) in [
        (EventKind::Progress, "进度", "停在之前的一次"),
        (EventKind::Notify, "通知", "没有发出"),
        (EventKind::Metric, "指标", "没有记下来"),
        (EventKind::ActionStart, "动作开始的明细", "没有记下来"),
        (EventKind::ActionEnd, "动作结束的明细", "没有记下来"),
        (EventKind::Mark, "标记", "没有记下来"),
    ] {
        let text = warning(Some(kind));
        assert!(
            text.contains(name) && text.contains(consequence) && !text.contains("拆开写"),
            "{text}"
        );
    }
    let unknown = warning(None);
    assert!(
        unknown.contains("认不出") && !unknown.contains("日志") && !unknown.contains("拆开写"),
        "{unknown}"
    );
    for text in [&log, &summary, &unknown] {
        assert!(
            text.contains(&size.to_string()) && text.contains(&MAX_EVENT_LINE_BYTES.to_string()),
            "{text}"
        );
    }
}

/// 同一种事件每个任务只在第一次写警告，之后只计数，任务结束时补一行合计；只丢了一行的不补。
#[tokio::test]
async fn the_same_kind_of_dropped_line_warns_once_per_task_and_is_totalled_at_the_end() {
    let summary = br#"{"type": "action_summary", "ts": 1, "names": {"#;
    let (mut forwarder, drain) = forwarder();
    for (i, size) in [5_000_000_u64, 9_000_000, 7_000_000]
        .into_iter()
        .enumerate()
    {
        let mut dropped = vec![too_long(0, size, summary)];
        if i == 1 {
            dropped.push(too_long(0, OVER, br#"{"type": "log", "message": "x"#));
        }
        forwarder
            .events(&EventChunk {
                bytes: Vec::new(),
                monotonic_ms: i as i64,
                dropped,
            })
            .await;
    }
    forwarder.drop_totals();
    forwarder.poll(true);
    drop(forwarder);
    let batches: Vec<LogBatch> = drain
        .await
        .unwrap()
        .into_iter()
        .filter_map(|m| match m.body {
            Some(agent_message::Body::Logs(batch)) => Some(batch),
            _ => None,
        })
        .collect();
    let texts: Vec<&str> = lines_of(&batches).iter().map(|l| l.text.as_str()).collect();
    let with = |needle: &str| texts.iter().filter(|t| t.contains(needle)).count();
    assert_eq!(texts.len(), 3, "{texts:#?}");
    assert_eq!(with("停在之前的一份"), 1, "动作摘要只写第一次：{texts:#?}");
    assert_eq!(
        with("拆开写"),
        1,
        "日志只丢了一行：只有它自己的警告：{texts:#?}"
    );
    let total = texts
        .iter()
        .find(|t| t.contains("一共被丢弃了"))
        .expect("合计");
    assert!(
        total.contains("动作摘要")
            && total.contains("3 行")
            && total.contains(&format!("{} 字节", 9_000_000)),
        "{total}"
    );
}

/// 管道 `data` 读完之后 `read_events` 交出的全部块：内容接起来，丢弃的行（位置按接起来之后的内容算）。
async fn read_all(data: &[u8]) -> (Vec<u8>, Vec<Dropped>) {
    let (tx, mut rx) = mpsc::channel(1024);
    read_events(data, tx, Arc::new(Semaphore::new(EVENT_CHUNK_BYTES))).await;
    let mut bytes = Vec::new();
    let mut dropped = Vec::new();
    while let Some(held) = rx.recv().await {
        let chunk = held.chunk;
        let base = bytes.len();
        dropped.extend(chunk.dropped.into_iter().map(|mut line| {
            line.at += base;
            line
        }));
        bytes.extend(chunk.bytes);
    }
    (bytes, dropped)
}

/// 丢弃的行的（位置，字节数，原因）。
fn shape(dropped: &[Dropped]) -> Vec<(usize, u64, DropReason)> {
    dropped.iter().map(|d| (d.at, d.size, d.reason)).collect()
}

/// 读这边按字节限住（#739）：预算用完时不再交出下一块，处理完（块被丢掉）才继续读。
/// 处理跟不上时管道里的内容留在管道里，写满后节点的写入等待，不会全攒进 Agent。
#[tokio::test]
async fn read_events_holds_the_next_chunk_until_the_budget_is_free_again() {
    // 每行约 1 KiB，共 200 KiB：每次读 64 KiB，读出来的每一块约 64 KiB、一共好几块。
    let line = log_event(&"x".repeat(1024 - 64));
    let mut data = Vec::new();
    for _ in 0..200 {
        data.extend_from_slice(&line);
    }
    let (tx, mut rx) = mpsc::channel(16);
    // 预算只够一块。
    let budget = Arc::new(Semaphore::new(64 * 1024));
    let reader = tokio::spawn(async move { read_events(&data[..], tx, budget).await });

    let first = rx.recv().await.expect("第一块");
    assert!(first.chunk.bytes.len() <= 64 * 1024, "一块不超过一次读的量");
    assert!(
        tokio::time::timeout(Duration::from_millis(200), rx.recv())
            .await
            .is_err(),
        "预算用完，第二块要等第一块处理完"
    );
    // 处理完第一块（这里直接丢掉，一样把预算还回去），第二块马上来。
    drop(first);
    let second = tokio::time::timeout(Duration::from_millis(2000), rx.recv())
        .await
        .expect("还了预算之后继续读")
        .expect("第二块");
    assert!(!second.chunk.bytes.is_empty());
    drop(second);
    while rx.recv().await.is_some() {}
    reader.await.unwrap();
}

#[tokio::test]
async fn read_events_hands_over_whole_lines_and_reports_the_unfinished_last_one() {
    let (bytes, dropped) = read_all(b"one\n\ntwo\nthree-without-newline").await;
    assert_eq!(bytes, b"one\n\ntwo\n");
    assert_eq!(
        shape(&dropped),
        vec![(b"one\n\ntwo\n".len(), 21, DropReason::Unfinished)]
    );
    assert!(
        dropped[0].head.is_empty(),
        "没写完的一行不认种类，也不留内容"
    );
    let (bytes, dropped) = read_all(b"one\n").await;
    assert_eq!(bytes, b"one\n");
    assert!(dropped.is_empty(), "最后一行写完了：没有警告");
}

/// 没写完的最后一行写一行警告：只有大小，没有内容。
#[tokio::test]
async fn the_unfinished_last_line_leaves_one_warning_with_its_size_only() {
    let batches = batches_of(vec![EventChunk {
        bytes: Vec::new(),
        monotonic_ms: 9,
        dropped: vec![Dropped {
            at: 0,
            size: 21,
            reason: DropReason::Unfinished,
            head: Vec::new(),
        }],
    }])
    .await;
    let lines = lines_of(&batches);
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].source(), LogSource::Agent);
    assert_eq!(lines[0].level(), LogLevel::Warn);
    assert!(
        lines[0].text.contains("没有写完") && lines[0].text.contains("21 字节"),
        "{}",
        lines[0].text
    );
}

#[tokio::test]
async fn a_line_of_exactly_the_cap_is_kept_and_one_byte_more_is_dropped() {
    let mut data = vec![b'a'; MAX_EVENT_LINE_BYTES];
    data.push(b'\n');
    data.extend(vec![b'b'; MAX_EVENT_LINE_BYTES + 1]);
    data.extend(b"\nnext\n");
    let (bytes, dropped) = read_all(&data).await;
    let mut expected = vec![b'a'; MAX_EVENT_LINE_BYTES];
    expected.extend(b"\nnext\n");
    assert!(bytes == expected, "留下的内容不对：{} 字节", bytes.len());
    assert_eq!(
        shape(&dropped),
        vec![(
            MAX_EVENT_LINE_BYTES + 1,
            MAX_EVENT_LINE_BYTES as u64 + 1,
            DropReason::TooLong
        )],
        "位置是它前面那一行（连换行）之后"
    );
}

/// 超长的一行跨很多次读取、中间读不到换行：整行都丢，丢到换行为止，之后的行照常。
#[tokio::test]
async fn the_rest_of_a_dropped_line_is_dropped_up_to_its_newline_whatever_the_read_sizes() {
    let junk = MAX_EVENT_LINE_BYTES * 2 + 12_345;
    let mut data = b"first\n".to_vec();
    data.extend(vec![b'x'; junk]);
    data.extend(b"\nsecond\n");
    data.extend(vec![b'y'; MAX_EVENT_LINE_BYTES + 1]);
    data.extend(b"\nthird\n");
    let (bytes, dropped) = read_all(&data).await;
    assert_eq!(bytes, b"first\nsecond\nthird\n");
    assert_eq!(
        shape(&dropped),
        vec![
            (b"first\n".len(), junk as u64, DropReason::TooLong),
            (
                b"first\nsecond\n".len(),
                MAX_EVENT_LINE_BYTES as u64 + 1,
                DropReason::TooLong
            )
        ]
    );
}

/// 被丢弃的行留下开头固定大小的一小段，不随行的长度变；认种类看的就是它。
#[tokio::test]
async fn a_dropped_line_keeps_a_fixed_size_head_whatever_its_length() {
    let head = br#"{"type": "action_summary", "ts": 1, "names": {"#;
    for filler in [MAX_EVENT_LINE_BYTES, MAX_EVENT_LINE_BYTES * 3 + 5] {
        let mut data = head.to_vec();
        data.extend(vec![b'x'; filler]);
        data.extend(b"\nafter\n");
        let (bytes, dropped) = read_all(&data).await;
        assert_eq!(bytes, b"after\n");
        assert_eq!(dropped.len(), 1);
        assert_eq!(
            dropped[0].head.len(),
            EVENT_HEAD_BYTES,
            "留下的开头大小固定"
        );
        assert_eq!(&dropped[0].head[..head.len()], head);
        assert_eq!(
            EventKind::of_head(&dropped[0].head),
            Some(EventKind::ActionSummary)
        );
    }
}

#[tokio::test]
async fn a_dropped_line_that_the_pipe_ends_in_the_middle_of_is_still_reported() {
    let mut data = b"ok\n".to_vec();
    data.extend(br#"{"type": "log", "message": ""#);
    data.extend(vec![b'x'; MAX_EVENT_LINE_BYTES + 100]);
    let (bytes, dropped) = read_all(&data).await;
    assert_eq!(bytes, b"ok\n");
    assert_eq!(dropped.len(), 1);
    assert_eq!(dropped[0].reason, DropReason::TooLong);
    assert_eq!(dropped[0].size, MAX_EVENT_LINE_BYTES as u64 + 100 + 28);
    assert_eq!(EventKind::of_head(&dropped[0].head), Some(EventKind::Log));
}
