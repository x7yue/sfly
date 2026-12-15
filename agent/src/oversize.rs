//! 被网关以「一条消息超过上限」断开时，标准错误里写明是哪一条（#745）。
//!
//! 控制面读到一条消息的长度前缀超过它的上限（`readMaxBytes`，#674）就结束这条流：状态是 `resource_exhausted`，
//! 说明是 `message size <声明的大小> is larger than configured readMaxBytes <上限>`。大小和上限都在说明里，但没说是
//! 什么消息。Agent 把最近发出的一小段（[`Recent`]：大小、叫法、属于哪个任务）记在这里，按说明里的大小去找：
//! 只找到一条才写它的名字，找到几条或者一条都没有就说不知道，不猜。这一行从不带消息的内容（日志行、结果里可能有
//! secret 值）。

use std::collections::VecDeque;
use std::sync::Mutex;

/// 最近记多少条（[`Recent`]）。
const RECENT: usize = 128;

/// 控制面那行说明里的声明大小与上限（字节）：`message size <大小> is larger than configured readMaxBytes <上限>`。
///
/// 只认这一种写法：开头是 `message size `，数字之后是 ` is larger than configured readMaxBytes `，后面还可以有别的
/// 内容。别的写法返回 `None`——不是这个错就不写那一行。
pub(crate) fn size_and_limit(message: &str) -> Option<(usize, usize)> {
    let (size, rest) = number(message.strip_prefix("message size ")?)?;
    let rest = rest.strip_prefix(" is larger than configured readMaxBytes ")?;
    let (limit, _) = number(rest)?;
    Some((size, limit))
}

/// 开头的十进制数字，和它后面的内容。
fn number(text: &str) -> Option<(usize, &str)> {
    let end = text
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(text.len());
    if end == 0 {
        return None;
    }
    Some((text[..end].parse().ok()?, &text[end..]))
}

/// 一条已经交给待发通道的消息：多大、是什么、属于哪个任务。
#[derive(Clone, Copy)]
pub(crate) struct Sent<'a> {
    /// 编码之后的字节数：控制面比的是长度前缀里的这个数。
    pub size: usize,
    /// 标准错误里的叫法（`result`、`log lines`……），见 `logs::channel::kind_and_task`。
    pub kind: &'static str,
    /// 任务 ID；没有任务的消息（心跳、Hello）是空字符串。
    pub task: &'a str,
}

/// 最近发给控制面的消息：按大小找出被网关拒掉的那一条（[`culprit`](Recent::culprit)）。
///
/// 为什么是最近 [`RECENT`] 条：待发通道最多排 64 条（`handshake::connect`），被拒的那条是传输层从通道里取走的，
/// 排在它后面、还没被取走的不超过这个容量，加上传输层手里的一两条，[`RECENT`] 留足余量。更早的消息早就不在
/// 这条连接的路上了，少记几条不会认错（只认唯一匹配，见 [`culprit`](Recent::culprit)）。
#[derive(Default)]
pub struct Recent {
    entries: Mutex<VecDeque<Entry>>,
}

struct Entry {
    size: usize,
    kind: &'static str,
    task: String,
}

impl Recent {
    /// 记下一条正要发出去的消息。锁坏掉时什么也不记：这只是诊断，不能影响发送。
    pub(crate) fn record(&self, sent: Sent<'_>) {
        let Ok(mut entries) = self.entries.lock() else {
            return;
        };
        if entries.len() == RECENT {
            entries.pop_front();
        }
        entries.push_back(Entry {
            size: sent.size,
            kind: sent.kind,
            task: sent.task.to_owned(),
        });
    }

    /// 说明里的声明大小对应哪一条：最近只有一条是这个大小才算找到。
    pub(crate) fn culprit(&self, size: usize) -> Culprit {
        let Ok(entries) = self.entries.lock() else {
            return Culprit::Unknown;
        };
        let mut same = entries.iter().filter(|entry| entry.size == size);
        let Some(first) = same.next() else {
            return Culprit::Unknown;
        };
        match same.count() {
            0 => Culprit::One {
                kind: first.kind,
                task: first.task.clone(),
            },
            others => Culprit::Several { count: others + 1 },
        }
    }
}

/// 说明里的声明大小在最近发出的消息里找到了什么。
pub(crate) enum Culprit {
    /// 只有这一条是这个大小：就是它。
    One { kind: &'static str, task: String },
    /// 最近有这么多条都是这个大小，分不清是哪一条。
    Several { count: usize },
    /// 最近发出的消息里没有这个大小。
    Unknown,
}

/// 被网关以「一条消息超过上限」断开时标准错误里的那一行：多大、上限多少、是哪一种、属于哪个任务；不带内容。
pub(crate) fn exceeded_line(size: usize, limit: usize, culprit: &Culprit) -> String {
    let head = format!(
        "message over limit: {size} bytes is larger than the control plane's readMaxBytes {limit}"
    );
    match culprit {
        Culprit::One { kind, task } if task.is_empty() => format!("{head}: {kind}"),
        Culprit::One { kind, task } => format!("{head}: {kind} of task {task}"),
        Culprit::Several { count } => format!(
            "{head}; unknown which one: {count} of the messages sent recently are that size"
        ),
        Culprit::Unknown => {
            format!("{head}; unknown which one: no message sent recently is that size")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent<'a>(size: usize, kind: &'static str, task: &'a str) -> Sent<'a> {
        Sent { size, kind, task }
    }

    #[test]
    fn the_declared_size_and_limit_are_read_from_the_control_planes_status() {
        assert_eq!(
            size_and_limit("message size 90000000 is larger than configured readMaxBytes 83886080"),
            Some((90_000_000, 83_886_080))
        );
        // 后面还有别的内容也认：大小和上限在前面。
        assert_eq!(
            size_and_limit(
                "message size 9 is larger than configured readMaxBytes 8: closing the stream"
            ),
            Some((9, 8))
        );
    }

    #[test]
    fn other_status_messages_are_not_a_message_limit() {
        for other in [
            "",
            "too many requests",
            // 只有上限，没有声明大小（#723 那条只认上限的解析仍用它，这里不认）。
            "larger than configured readMaxBytes 83886080",
            "message size 90000000 is larger than readMaxBytes 83886080",
            "message size is larger than configured readMaxBytes 83886080",
            "message size 90000000 is larger than configured readMaxBytes ",
            "message size 90000000 is larger than configured readMaxBytes unknown",
        ] {
            assert_eq!(size_and_limit(other), None, "{other:?}");
        }
    }

    #[test]
    fn the_one_message_of_that_size_is_named() {
        let recent = Recent::default();
        recent.record(sent(12, "heartbeat", ""));
        recent.record(sent(90_000_000, "result", "task-1"));
        recent.record(sent(13, "heartbeat", ""));

        let line = exceeded_line(90_000_000, 83_886_080, &recent.culprit(90_000_000));
        assert_eq!(
            line,
            "message over limit: 90000000 bytes is larger than the control plane's readMaxBytes 83886080: result of task task-1"
        );
    }

    #[test]
    fn a_message_without_a_task_is_named_without_one() {
        let recent = Recent::default();
        recent.record(sent(1_048_577, "hello", ""));

        let line = exceeded_line(1_048_577, 1_048_576, &recent.culprit(1_048_577));
        assert_eq!(
            line,
            "message over limit: 1048577 bytes is larger than the control plane's readMaxBytes 1048576: hello"
        );
    }

    #[test]
    fn several_messages_of_that_size_are_not_guessed() {
        let recent = Recent::default();
        recent.record(sent(9_000, "result", "task-1"));
        recent.record(sent(9_000, "result", "task-2"));

        let line = exceeded_line(9_000, 8_000, &recent.culprit(9_000));
        assert_eq!(
            line,
            "message over limit: 9000 bytes is larger than the control plane's readMaxBytes 8000; \
             unknown which one: 2 of the messages sent recently are that size"
        );
    }

    #[test]
    fn a_size_that_was_not_sent_is_not_guessed() {
        let recent = Recent::default();
        recent.record(sent(9_001, "result", "task-1"));

        let line = exceeded_line(9_000, 8_000, &recent.culprit(9_000));
        assert_eq!(
            line,
            "message over limit: 9000 bytes is larger than the control plane's readMaxBytes 8000; \
             unknown which one: no message sent recently is that size"
        );
    }

    #[test]
    fn only_the_last_messages_are_remembered() {
        let recent = Recent::default();
        for size in 0..=RECENT {
            recent.record(sent(size, "heartbeat", ""));
        }
        // 最早的一条已经被挤出去了。
        assert!(matches!(recent.culprit(0), Culprit::Unknown));
        assert!(matches!(recent.culprit(1), Culprit::One { .. }));
        assert!(matches!(recent.culprit(RECENT), Culprit::One { .. }));
    }
}
