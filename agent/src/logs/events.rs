//! 事件管道（`events.fifo`）：按块读出完整的行（[`read_events`]），一行太长或没写完时丢弃并说明，解析成 [`Event`]。

use std::fmt;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::{Deserializer, MapAccess, Visitor};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use crate::clock;
use crate::metrics::Labels;
use crate::proto::{ActionEvent, ActionField, ActionResult, LogLevel, action_event};

use super::{EVENT_CHUNK_BYTES, EVENT_READ_BYTES, MAX_EVENT_LINE_BYTES};

/// 事件管道里读出的一块完整内容（若干行事件）。
pub(super) struct EventChunk {
    pub(super) bytes: Vec<u8>,
    /// 读到这一块时的单调时钟读数：这一块里的每个事件（日志、进度、指标）都用它，不逐行读时钟。
    /// 事件的 Agent 时间是 SDK 记的（[`sdk_time_ms`]），这里不读。
    pub(super) monotonic_ms: i64,
    /// 这一块里读到结尾、被丢弃的行（[`Dropped`]）：位置之前的内容先处理、再写这一行的警告，警告就排在被丢弃的行原来所在的地方。
    /// 管道在一行中间关闭时，这一行也算（位置是 0）。
    pub(super) dropped: Vec<Dropped>,
}

/// 读出来、还没处理完的一块，和它占着的读取预算：这一块处理完（或者丢掉）时预算才还回去。
/// 读这边占用的字节数到了 [`super::EVENT_CHUNK_BYTES`] 就停下不读管道，管道写满后节点的写入等待（#739）。
pub(super) struct HeldChunk {
    pub(super) chunk: EventChunk,
    _permit: OwnedSemaphorePermit,
}

/// 事件管道里被丢弃的一行：只留下大小和开头的一小段，不留内容。
pub(super) struct Dropped {
    /// 这一行原来在 [`EventChunk::bytes`] 里的位置。
    pub(super) at: usize,
    /// 这一行的字节数（不含换行）。
    pub(super) size: u64,
    /// 为什么丢。
    pub(super) reason: DropReason,
    /// 这一行开头最多 [`EVENT_HEAD_BYTES`] 个字节（固定大小，不随行的长度变），只用来认出事件的种类（[`EventKind::of_head`]），
    /// 不写进日志。[`DropReason::Unfinished`] 不认种类，不留。
    pub(super) head: Vec<u8>,
}

/// 事件管道的一行为什么被丢弃。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DropReason {
    /// 超过 [`MAX_EVENT_LINE_BYTES`]（包括还没读到的后半截，一直丢到这一行的换行；管道在这一行中间关闭也算）。
    TooLong,
    /// 管道关闭时最后一行没有写完（没有换行结尾）：和超长的行一样不处理，只是原来不吭声。
    Unfinished,
}

/// 被丢弃的一行开头留下的字节数：认出 `type` 够了（SDK 写的事件 `type` 是第一个字段，最长的 `action_summary` 也只在开头几十个字节里）。
pub(super) const EVENT_HEAD_BYTES: usize = 256;

/// 事件的种类（事件里的 `type`，[`Event`]）：丢弃一行时用它说明丢的是什么、后果是什么。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum EventKind {
    Log,
    Progress,
    Metric,
    Notify,
    ActionSummary,
    ActionStart,
    ActionEnd,
    Mark,
}

/// 事件里的 `type` 和它对应的种类（[`Event`] 的各个变体）：两端和用例表里的 `event_types` 一致。
pub(super) const EVENT_KINDS: [(&str, EventKind); 8] = [
    ("log", EventKind::Log),
    ("progress", EventKind::Progress),
    ("metric", EventKind::Metric),
    ("notify", EventKind::Notify),
    ("action_summary", EventKind::ActionSummary),
    ("action_start", EventKind::ActionStart),
    ("action_end", EventKind::ActionEnd),
    ("mark", EventKind::Mark),
];

impl EventKind {
    /// 从一行开头的一小段认出事件的种类：`{"type": "名字"` 开头（`type` 是第一个字段，前后可以有 JSON 允许的空白），
    /// 名字是认识的种类。认不出（不是对象、`type` 不是第一个字段、种类不认识、开头被截断）是 `None`。
    /// 不解析整行：这一行被丢了，也不是一个能解析的完整 JSON。
    pub(super) fn of_head(head: &[u8]) -> Option<EventKind> {
        fn skip(bytes: &[u8]) -> &[u8] {
            let start = bytes
                .iter()
                .position(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
                .unwrap_or(bytes.len());
            &bytes[start..]
        }
        let rest = skip(head).strip_prefix(b"{")?;
        let rest = skip(rest).strip_prefix(b"\"type\"")?;
        let rest = skip(rest).strip_prefix(b":")?;
        let rest = skip(rest).strip_prefix(b"\"")?;
        let end = rest.iter().position(|&b| b == b'"')?;
        let name = &rest[..end];
        EVENT_KINDS
            .iter()
            .find(|(type_name, _)| type_name.as_bytes() == name)
            .map(|&(_, kind)| kind)
    }
}

/// 认出的种类（`None` = 认不出）叫什么：写在警告里，只用固定的名字，不用被丢的内容。
fn kind_name(kind: Option<EventKind>) -> &'static str {
    match kind {
        Some(EventKind::Log) => "日志",
        Some(EventKind::Progress) => "进度",
        Some(EventKind::Metric) => "指标",
        Some(EventKind::Notify) => "通知",
        Some(EventKind::ActionSummary) => "动作摘要",
        Some(EventKind::ActionStart) => "动作开始的明细",
        Some(EventKind::ActionEnd) => "动作结束的明细",
        Some(EventKind::Mark) => "标记",
        None => "认不出种类的内容",
    }
}

/// 超过上限的一行被丢弃时写的警告：只写种类、大小和上限，不写这一行的内容；认得出种类时写这一种丢了以后会怎样。
pub(super) fn too_long_warning(kind: Option<EventKind>, size: u64) -> String {
    let what = match kind {
        Some(EventKind::Log) => "这条日志没有记下来。日志写得太长，请拆开写",
        Some(EventKind::ActionSummary) => {
            "动作摘要没有更新，停在之前的一份（动作名称的种类太多，摘要太大了）"
        }
        Some(EventKind::Progress) => "进度没有更新，停在之前的一次",
        Some(EventKind::Notify) => "这条通知没有发出",
        Some(EventKind::Metric) => "这个指标点没有记下来",
        Some(EventKind::ActionStart | EventKind::ActionEnd | EventKind::Mark) => {
            "这条动作明细没有记下来"
        }
        None => "这一行开头认不出是哪一种事件，说不清丢掉的是什么",
    };
    format!(
        "事件管道里的一行有 {size} 字节，超过上限 {MAX_EVENT_LINE_BYTES} 字节，已丢弃：这一行是{}，{what}",
        kind_name(kind)
    )
}

/// 管道关闭时最后一行没有写完的警告。
pub(super) fn unfinished_warning(size: u64) -> String {
    format!("事件管道关闭时最后一行没有写完（没有换行结尾，有 {size} 字节），已丢弃")
}

/// 任务里同一种事件超过上限被丢弃的合计：这一种第一次丢弃时写完整的警告，之后只计数，任务结束时写一行合计。
#[derive(Default)]
pub(super) struct DropTotal {
    pub(super) lines: u64,
    pub(super) largest: u64,
}

pub(super) fn drop_total_warning(kind: Option<EventKind>, total: &DropTotal) -> String {
    format!(
        "这个任务事件管道里超过上限的{}一共被丢弃了 {} 行，最大的一行有 {} 字节",
        kind_name(kind),
        total.lines,
        total.largest
    )
}

/// SDK 事件的 Agent 时间：事件带时间戳时用它（SDK 读的是系统时钟，经 [`clock::to_agent_time_ms`] 换算），
/// 没带时取现在。
pub(super) fn sdk_time_ms(ts: Option<i64>) -> i64 {
    ts.map_or_else(clock::agent_time_ms, clock::to_agent_time_ms)
}

/// 事件管道中的一行（sfly.context）。
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum Event {
    Log {
        #[serde(default)]
        ts: Option<i64>,
        #[serde(default)]
        level: String,
        #[serde(default)]
        message: String,
    },
    Progress {
        #[serde(default)]
        ts: Option<i64>,
        current: f64,
        #[serde(default)]
        total: Option<f64>,
        #[serde(default)]
        message: String,
    },
    Metric {
        #[serde(default)]
        ts: Option<i64>,
        name: String,
        /// `gauge`（默认）| `counter`。
        #[serde(default)]
        kind: String,
        value: f64,
        /// 标签（键 → 值）；不带标签时没有这个字段。
        #[serde(default)]
        labels: Labels,
    },
    /// 内容由 SDK 和控制面约定，原文转发。
    Notify {},
    /// 动作摘要：内容由 SDK 和控制面约定，原文转发。
    #[serde(rename = "action_summary")]
    ActionSummary {},
    /// 一个动作开始。
    #[serde(rename = "action_start")]
    ActionStart {
        #[serde(default)]
        ts: Option<i64>,
        #[serde(default)]
        mono: Option<i64>,
        id: u64,
        #[serde(default)]
        parent: Option<u64>,
        depth: u32,
        name: String,
        #[serde(default)]
        fields: Fields,
        /// 补发的（超过每种名称的上限、因为失败才补上明细）。
        #[serde(default)]
        late: bool,
    },
    /// 一个动作结束。
    #[serde(rename = "action_end")]
    ActionEnd {
        #[serde(default)]
        ts: Option<i64>,
        #[serde(default)]
        mono: Option<i64>,
        id: u64,
        result: EndResult,
        #[serde(default)]
        reason: Option<String>,
        /// `note()` 补充的字段。
        #[serde(default)]
        fields: Fields,
    },
    /// 一个标记。
    Mark {
        #[serde(default)]
        ts: Option<i64>,
        #[serde(default)]
        mono: Option<i64>,
        id: u64,
        #[serde(default)]
        parent: Option<u64>,
        depth: u32,
        name: String,
        #[serde(default)]
        fields: Fields,
    },
}

/// `action_end` 的 `result`。
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum EndResult {
    Success,
    Failed,
    Unfinished,
}

impl From<EndResult> for ActionResult {
    fn from(result: EndResult) -> Self {
        match result {
            EndResult::Success => ActionResult::Success,
            EndResult::Failed => ActionResult::Failed,
            EndResult::Unfinished => ActionResult::Unfinished,
        }
    }
}

/// 事件里的 `fields` 对象（键 → 字符串值），保持键在 JSON 里出现的先后：proto 用 `repeated ActionField` 就是为了保序。
/// 不用 [`Labels`]：它按键排序。
#[derive(Default)]
pub(super) struct Fields(pub(super) Vec<ActionField>);

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FieldsVisitor;

        impl<'de> Visitor<'de> for FieldsVisitor {
            type Value = Fields;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object with string values")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Fields, A::Error> {
                let mut fields = Vec::with_capacity(map.size_hint().unwrap_or(0));
                while let Some((key, value)) = map.next_entry()? {
                    fields.push(ActionField { key, value });
                }
                Ok(Fields(fields))
            }
        }

        deserializer.deserialize_map(FieldsVisitor)
    }
}

/// 一个动作明细事件。Agent 时间取 SDK 写的 `ts`；单调时钟读数优先取 SDK 写的 `mono`（大于 0），
/// 没有时取读到这一块时的读数 `read_at`（和日志一样）。
pub(super) fn detail(
    ts: Option<i64>,
    mono: Option<i64>,
    read_at: i64,
    kind: action_event::Kind,
) -> ActionEvent {
    ActionEvent {
        time_unix_ms: sdk_time_ms(ts),
        monotonic_ms: mono.filter(|&mono| mono > 0).unwrap_or(read_at),
        kind: Some(kind),
    }
}

/// 读取事件管道，把以换行结尾的完整内容按块交给 `chunks`，直到所有写端关闭。
/// 每块带上读到它的那一刻的单调时钟读数：SDK 不改，事件的单调时钟读数由 Agent 在这里打上。
/// 通道有界：处理跟不上时不再读管道，写满后 SDK 的写入等待（背压），Agent 内存里不会越积越多。
///
/// 丢弃的行记在读到这一行结尾的那一块的 [`EventChunk::dropped`] 里（大小、开头一小段、原因），不留内容：
/// - 一行超过 [`MAX_EVENT_LINE_BYTES`] 时整行丢弃（包括还没读到的后半截，一直丢到这一行的换行）；
///   不是读到什么就先攒着，攒到换行才发现太长；
/// - 管道关闭时最后一行没有换行结尾（没写完）：丢弃，原因 [`DropReason::Unfinished`]；
///   管道在超长行的中间关闭时，这一行按超长算。
pub(super) async fn read_events(
    mut pipe: impl AsyncRead + Unpin,
    chunks: mpsc::Sender<HeldChunk>,
    budget: Arc<Semaphore>,
) {
    let mut partial = Vec::new();
    // 正在丢弃一行：到现在为止的字节数，和这一行开头的一小段。
    let mut discarding: Option<(u64, Vec<u8>)> = None;
    let mut buf = vec![0u8; EVENT_READ_BYTES];
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let monotonic_ms = clock::monotonic_ms();
        let mut bytes = Vec::new();
        let mut dropped: Vec<Dropped> = Vec::new();
        let mut rest = &buf[..n];
        while !rest.is_empty() {
            let (piece, ended) = match rest.iter().position(|&b| b == b'\n') {
                Some(i) => (&rest[..i], true),
                None => (rest, false),
            };
            rest = &rest[(piece.len() + usize::from(ended)).min(rest.len())..];
            if let Some((size, head)) = discarding.as_mut() {
                *size += piece.len() as u64;
                if ended {
                    dropped.push(Dropped {
                        at: bytes.len(),
                        size: *size,
                        reason: DropReason::TooLong,
                        head: std::mem::take(head),
                    });
                    discarding = None;
                }
                continue;
            }
            partial.extend_from_slice(piece);
            if partial.len() > MAX_EVENT_LINE_BYTES {
                let size = partial.len() as u64;
                let head = partial[..EVENT_HEAD_BYTES].to_vec();
                if ended {
                    dropped.push(Dropped {
                        at: bytes.len(),
                        size,
                        reason: DropReason::TooLong,
                        head,
                    });
                } else {
                    discarding = Some((size, head));
                }
                partial.clear();
            } else if ended {
                bytes.append(&mut partial);
                bytes.push(b'\n');
            }
        }
        if bytes.is_empty() && dropped.is_empty() {
            continue;
        }
        let sent = bytes.len();
        // 这一块要占的读取预算：读这边的合计到了上限就在这里等，处理跟不上时不再读管道（节点写满后等待）。
        //
        // 许可数超过预算总量时 tokio 不报错，会一直等下去（静默死锁），所以这里把「一块不超过预算」钉成断言：
        // 一块最多是一整行（[`MAX_EVENT_LINE_BYTES`]）加上同一次读取里排在它前后的完整行（一次读取
        // [`EVENT_READ_BYTES`]），预算 [`EVENT_CHUNK_BYTES`] 是 [`MAX_EVENT_LINE_BYTES`] 的两倍，装得下。
        // 改坏这两个常量的关系时，在测试里当场断掉，不会变成转发莫名其妙地停住。
        assert!(
            sent <= EVENT_CHUNK_BYTES,
            "事件管道的一块 {sent} 字节超过读取预算 {EVENT_CHUNK_BYTES} 字节：\
             `MAX_EVENT_LINE_BYTES` 和 `EVENT_CHUNK_BYTES` 的关系被改坏了"
        );
        let permits = u32::try_from(sent).expect("一块不超过读取预算（8 MiB），装得进 u32");
        // 预算不会被关闭（没有地方调 `Semaphore::close`）：`Err` 分支留着，将来真的关闭时读取任务安静退出，不 panic。
        let Ok(permit) = budget.clone().acquire_many_owned(permits).await else {
            return;
        };
        if chunks
            .send(HeldChunk {
                chunk: EventChunk {
                    bytes,
                    monotonic_ms,
                    dropped,
                },
                _permit: permit,
            })
            .await
            .is_err()
        {
            return;
        }
    }
    // 管道关闭：还在丢弃的超长行、没有写完的最后一行都要说一声。
    let last = match discarding {
        Some((size, head)) => Some(Dropped {
            at: 0,
            size,
            reason: DropReason::TooLong,
            head,
        }),
        None if !partial.is_empty() => Some(Dropped {
            at: 0,
            size: partial.len() as u64,
            reason: DropReason::Unfinished,
            head: Vec::new(),
        }),
        None => None,
    };
    if let Some(last) = last {
        // 空块也占一个字节的预算：`acquire_many_owned(0)` 恒成功，写成 0 要另外解释为什么可以不等；
        // 一个字节和别的块一样排队，处理腾出地方才发得出去。`Err` 分支同上，留给将来关闭预算。
        let Ok(permit) = budget.clone().acquire_owned().await else {
            return;
        };
        let _ = chunks
            .send(HeldChunk {
                chunk: EventChunk {
                    bytes: Vec::new(),
                    monotonic_ms: clock::monotonic_ms(),
                    dropped: vec![last],
                },
                _permit: permit,
            })
            .await;
    }
}

pub(super) fn sdk_level(level: &str) -> LogLevel {
    match level {
        "debug" => LogLevel::Debug,
        "warn" | "warning" => LogLevel::Warn,
        "error" => LogLevel::Error,
        _ => LogLevel::Info,
    }
}
