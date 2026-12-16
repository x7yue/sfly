//! 一个任务的转发（[`Forwarder`]）：给日志编号、按批发出，进度和动作摘要只发最新一份，动作明细按批发出。

use std::collections::BTreeMap;
use std::time::Duration;

use prost::Message as _;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use crate::clock;
use crate::metrics::Merger;
use crate::proto::{
    self, ActionBatch, ActionEvent, ActionResult, ActionSummary, AgentMessage, LogBatch, LogLevel,
    LogLine, LogSource, MetricBatch, Notification, Progress, action_event, agent_message,
};
use crate::time_jump;

use super::channel::Telemetry;
use super::events::{
    DropReason, DropTotal, Dropped, Event, EventChunk, EventKind, HeldChunk, detail,
    drop_total_warning, sdk_level, sdk_time_ms, too_long_warning, unfinished_warning,
};
use super::lines::{Line, LineSplitter};
use super::{
    DRAIN_TIMEOUT, LATEST_INTERVAL, MAX_BATCH_ACTIONS, MAX_BATCH_BYTES, MAX_BATCH_LINES,
    MAX_LINE_BYTES, Pending, TICK,
};

pub(super) struct Forwarder {
    pub(super) task_id: String,
    pub(super) attempt: u32,
    pub(super) telemetry: Telemetry,
    pub(super) seq: u64,
    /// 动作明细批次的序号（任务内从 1 开始，每批加一；断线重连后接着之前的值，不从头来）。
    pub(super) actions_seq: u64,
    pub(super) pending: Vec<Pending>,
    /// `pending` 编码之后大约的字节数（[`Pending::size`] 之和），到 [`MAX_BATCH_BYTES`] 就发出。
    pub(super) pending_bytes: usize,
    pub(super) progress: Latest<Progress>,
    /// 动作摘要那一行的原文。
    pub(super) action_summary: Latest<String>,
    /// 还没发出的动作明细，按事件管道里的先后。
    pub(super) actions: Vec<ActionEvent>,
    /// `actions` 编码之后的字节数，到 [`MAX_BATCH_BYTES`] 就发出。
    pub(super) actions_bytes: usize,
    /// 还没发出的指标点。
    pub(super) metrics: Merger,
    pub(super) throttle: Throttle,
    /// Agent 时间跳变的检测。
    pub(super) time_jumps: time_jump::Watch,
    /// 事件管道里超过上限被丢弃的行，按种类（`None` = 认不出）合计：每一种只在第一次写警告，任务结束时写合计（[`Forwarder::drop_totals`]）。
    pub(super) too_long: BTreeMap<Option<EventKind>, DropTotal>,
}

/// 只保留最新值、每秒最多发一次的上报（进度、动作摘要）。
pub(super) struct Latest<T> {
    /// 还没发出的最新值。
    value: Option<T>,
    pub(super) sent_at: Option<Instant>,
}

impl<T> Default for Latest<T> {
    fn default() -> Self {
        Latest {
            value: None,
            sent_at: None,
        }
    }
}

impl<T> Latest<T> {
    pub(super) fn set(&mut self, value: T) {
        self.value = Some(value);
    }

    /// 距上一次发出满 [`LATEST_INTERVAL`]（或 `last`：任务结束）时取出最新值。
    pub(super) fn take_due(&mut self, last: bool) -> Option<T> {
        let due = last
            || self
                .sent_at
                .is_none_or(|at| at.elapsed() >= LATEST_INTERVAL);
        let value = if due { self.value.take() } else { None };
        if value.is_some() {
            self.sent_at = Some(Instant::now());
        }
        value
    }
}

/// 测试用的转发限速（[`Pump::start`](super::Pump::start) 的 `forward_rate`）：按累计处理的字节数等到对应的时刻。
pub(super) struct Throttle {
    /// 每秒字节数，0 = 不限制。
    rate: u64,
    started: Instant,
    bytes: u64,
}

impl Throttle {
    pub(super) fn new(rate: u64) -> Throttle {
        Throttle {
            rate,
            started: Instant::now(),
            bytes: 0,
        }
    }

    async fn pace(&mut self, bytes: usize) {
        if self.rate == 0 {
            return;
        }
        self.bytes += bytes as u64;
        let due = self.started + Duration::from_secs_f64(self.bytes as f64 / self.rate as f64);
        if due > Instant::now() {
            tokio::time::sleep_until(due).await;
        }
    }
}

impl Forwarder {
    pub(super) async fn run(
        mut self,
        mut lines: mpsc::Receiver<Vec<Pending>>,
        mut events: mpsc::Receiver<HeldChunk>,
        mut exited: oneshot::Receiver<()>,
    ) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut pipes_open = true;
        let mut events_open = true;
        loop {
            tokio::select! {
                chunk = lines.recv(), if pipes_open => match chunk {
                    Some(chunk) => self.lines(chunk).await,
                    None => pipes_open = false,
                },
                chunk = events.recv(), if events_open => match chunk {
                    Some(held) => self.events(&held.chunk).await,
                    None => events_open = false,
                },
                _ = tick.tick() => {
                    self.note_time_jump();
                    self.poll(false);
                }
                _ = &mut exited => break,
            }
        }
        // 执行器已退出：等管道关闭（后台子进程可能还持有它们，最多等一会儿）。
        let deadline = Instant::now() + DRAIN_TIMEOUT;
        while pipes_open || events_open {
            tokio::select! {
                chunk = lines.recv(), if pipes_open => match chunk {
                    Some(chunk) => self.lines(chunk).await,
                    None => pipes_open = false,
                },
                chunk = events.recv(), if events_open => match chunk {
                    Some(held) => self.events(&held.chunk).await,
                    None => events_open = false,
                },
                () = tokio::time::sleep_until(deadline) => break,
            }
        }
        self.drop_totals();
        self.poll(true);
    }

    /// 排一行日志。比一批的字节上限（[`MAX_BATCH_BYTES`]）还大的一行：先把攒着的发出去，这一行自己成一批，
    /// 不和前面的合成一批（合成一批的话，这一批比队列剩下的空间大时整批被丢掉，前面正常的行也跟着丢）。
    /// 排进去之后一批满了（条数或字节数）也在这里发，不等调用的人再检查一次：`warn` / `drop_totals` 也走这条路，
    /// 它们之后不一定有人调 [`Forwarder::flush_full_batch`]。任务收尾时 `drop_totals` 把积压的行加上几条告警
    /// 凑成超过 [`MAX_BATCH_LINES`] 的一批，控制面按行数上限截掉队尾，告警正好在队尾（#1226）。
    fn push_pending(&mut self, line: Pending) {
        let size = line.size();
        if size > MAX_BATCH_BYTES {
            self.flush_lines();
        }
        self.pending_bytes += size;
        self.pending.push(line);
        if self.pending.len() >= MAX_BATCH_LINES || self.pending_bytes >= MAX_BATCH_BYTES {
            self.flush_lines();
        }
    }

    /// 排一个动作明细事件，规矩同 [`Forwarder::push_pending`]。
    fn push_action(&mut self, event: ActionEvent) {
        let size = event.encoded_len();
        if size > MAX_BATCH_BYTES {
            self.flush_actions();
        }
        self.actions_bytes += size;
        self.actions.push(event);
    }

    /// 一批攒满了（条数或字节数）就发出，不等下一个 [`TICK`]。
    fn flush_full_batch(&mut self) {
        if self.pending.len() >= MAX_BATCH_LINES || self.pending_bytes >= MAX_BATCH_BYTES {
            self.flush_lines();
        }
        if self.actions.len() >= MAX_BATCH_ACTIONS || self.actions_bytes >= MAX_BATCH_BYTES {
            self.flush_actions();
        }
    }

    /// 处理标准输出 / 标准错误的一块行。
    pub(super) async fn lines(&mut self, chunk: Vec<Pending>) {
        for line in chunk {
            self.throttle
                .pace(line.text.len() + line.before.len() + line.after.len())
                .await;
            self.push_pending(line);
            self.flush_full_batch();
        }
    }

    /// 处理事件管道里的一块完整内容。
    pub(super) async fn events(&mut self, chunk: &EventChunk) {
        self.throttle.pace(chunk.bytes.len()).await;
        let mut dropped = chunk.dropped.iter().peekable();
        let mut rest = chunk.bytes.as_slice();
        let mut offset = 0;
        loop {
            // 被丢弃的行原来所在的位置：它前面的行都处理完了，这里写它的警告（只写大小，不带内容）。
            while let Some(line) = dropped.next_if(|line| line.at <= offset) {
                self.dropped_line(line, chunk.monotonic_ms);
                self.flush_full_batch();
            }
            if rest.is_empty() {
                break;
            }
            let end = rest.iter().position(|&b| b == b'\n').unwrap_or(rest.len());
            let line = &rest[..end];
            let consumed = (end + 1).min(rest.len());
            rest = &rest[consumed..];
            offset += consumed;
            if !line.is_empty() {
                self.event(line, chunk.monotonic_ms);
                self.flush_full_batch();
            }
        }
    }

    /// 一行被丢弃：写一行 Agent 警告（来源 agent、级别 warn）。超过上限的行认出种类，写这一种丢了以后会怎样；
    /// 同一种在这个任务里第一次丢时写完整的警告，之后只计数，任务结束时写一行合计（[`Forwarder::drop_totals`]）：
    /// 摘要每秒一份，节点跑一小时不会写出几千行同样的警告。
    fn dropped_line(&mut self, line: &Dropped, monotonic_ms: i64) {
        let text = match line.reason {
            DropReason::Unfinished => unfinished_warning(line.size),
            DropReason::TooLong => {
                let kind = EventKind::of_head(&line.head);
                let total = self.too_long.entry(kind).or_default();
                total.lines += 1;
                total.largest = total.largest.max(line.size);
                if total.lines > 1 {
                    return;
                }
                too_long_warning(kind, line.size)
            }
        };
        self.warn(text, monotonic_ms);
    }

    /// 任务结束：这一种事件被丢弃过不止一行的，写一行合计（丢了几行、最大的一行多大）。
    pub(super) fn drop_totals(&mut self) {
        for (kind, total) in std::mem::take(&mut self.too_long) {
            if total.lines > 1 {
                self.warn(drop_total_warning(kind, &total), clock::monotonic_ms());
            }
        }
    }

    /// Agent 自己写一行警告日志（来源 agent、级别 warn）。
    fn warn(&mut self, text: String, monotonic_ms: i64) {
        self.push_pending(Pending {
            before: String::new(),
            after: String::new(),
            continues: false,
            time_unix_ms: clock::agent_time_ms(),
            monotonic_ms,
            source: LogSource::Agent,
            level: LogLevel::Warn,
            text,
        });
    }

    /// 事件里的一段文字记成日志：超过 [`MAX_LINE_BYTES`] 就拆成几条，每条带上下文（和标准输出的超长行一样）；
    /// 每条都检查一次要不要发出这一批，一条很长的日志不会攒成一个很大的批。
    fn push_text(&mut self, text: String, time_unix_ms: i64, monotonic_ms: i64, level: LogLevel) {
        let push = |this: &mut Self, line: Line| {
            this.push_pending(Pending {
                before: line.before,
                after: line.after,
                continues: line.continues,
                time_unix_ms,
                monotonic_ms,
                source: LogSource::Sdk,
                level,
                text: line.text,
            });
            this.flush_full_batch();
        };
        if text.len() <= MAX_LINE_BYTES {
            push(
                self,
                Line {
                    text,
                    before: String::new(),
                    after: String::new(),
                    continues: false,
                },
            );
            return;
        }
        let mut pieces = Vec::new();
        LineSplitter::split_whole(text, |line| pieces.push(line));
        for line in pieces {
            push(self, line);
        }
    }

    /// 处理事件管道里的一行；`monotonic_ms` 是读到它所在的那一块时的单调时钟读数，日志、进度和指标都用它。
    fn event(&mut self, line: &[u8], monotonic_ms: i64) {
        match serde_json::from_slice::<Event>(line) {
            Ok(Event::Log { ts, level, message }) => {
                self.push_text(message, sdk_time_ms(ts), monotonic_ms, sdk_level(&level));
            }
            Ok(Event::Progress {
                ts,
                current,
                total,
                message,
            }) => self.progress.set(Progress {
                task_id: self.task_id.clone(),
                attempt: self.attempt,
                current,
                total,
                message,
                time_unix_ms: sdk_time_ms(ts),
                monotonic_ms,
            }),
            Ok(Event::Metric {
                ts,
                name,
                kind,
                value,
                labels,
            }) => self
                .metrics
                .add(monotonic_ms, sdk_time_ms(ts), name, labels, &kind, value),
            // 通知排在节点在它之前写的日志后面。
            Ok(Event::Notify {}) => {
                self.flush_lines();
                self.send(agent_message::Body::Notification(Notification {
                    task_id: self.task_id.clone(),
                    attempt: self.attempt,
                    event_json: String::from_utf8_lossy(line).into_owned(),
                }));
            }
            Ok(Event::ActionSummary {}) => self
                .action_summary
                .set(String::from_utf8_lossy(line).into_owned()),
            Ok(Event::ActionStart {
                ts,
                mono,
                id,
                parent,
                depth,
                name,
                fields,
                late,
            }) => self.push_action(detail(
                ts,
                mono,
                monotonic_ms,
                action_event::Kind::Start(proto::ActionStart {
                    id,
                    parent,
                    depth,
                    name,
                    fields: fields.0,
                    late,
                }),
            )),
            Ok(Event::ActionEnd {
                ts,
                mono,
                id,
                result,
                reason,
                fields,
            }) => self.push_action(detail(
                ts,
                mono,
                monotonic_ms,
                action_event::Kind::End(proto::ActionEnd {
                    id,
                    result: ActionResult::from(result).into(),
                    reason,
                    fields: fields.0,
                }),
            )),
            Ok(Event::Mark {
                ts,
                mono,
                id,
                parent,
                depth,
                name,
                fields,
            }) => self.push_action(detail(
                ts,
                mono,
                monotonic_ms,
                action_event::Kind::Mark(proto::ActionMark {
                    id,
                    parent,
                    depth,
                    name,
                    fields: fields.0,
                }),
            )),
            // 不认识的内容原样记成一行 SDK 日志（太长就拆开，同上）。
            Err(_) => self.push_text(
                String::from_utf8_lossy(line).into_owned(),
                clock::agent_time_ms(),
                monotonic_ms,
                LogLevel::Info,
            ),
        }
    }

    /// Agent 时间跳变了（[`time_jump`]）就往日志里写一行提示：排在已经读到的行之后，沿用任务的日志序号。
    /// 只在检查点调用，不在逐行处理的路径上。
    fn note_time_jump(&mut self) {
        let Some(jump) = self.time_jumps.check() else {
            return;
        };
        self.flush_lines();
        self.push_pending(Pending {
            before: String::new(),
            after: String::new(),
            continues: false,
            time_unix_ms: jump.after_ms,
            monotonic_ms: clock::monotonic_ms(),
            source: LogSource::Agent,
            level: LogLevel::Warn,
            text: jump.notice(),
        });
    }

    /// 发出这一批日志和动作明细；进度、动作摘要、指标到时间（或 `last`）时发出。
    pub(super) fn poll(&mut self, last: bool) {
        self.flush_lines();
        self.flush_actions();
        if let Some(progress) = self.progress.take_due(last) {
            self.send(agent_message::Body::Progress(progress));
        }
        if let Some(event_json) = self.action_summary.take_due(last) {
            self.telemetry.send_action_summary(ActionSummary {
                task_id: self.task_id.clone(),
                attempt: self.attempt,
                event_json,
                // 序号由 `Telemetry` 成形时分配（被新版顶替时沿用最早那份未确认的序号，#1166）。
                seq: 0,
            });
        }
        // 平时一秒（按单调时钟）的宽限期一结束（下一个检查点，最多晚 TICK）就发出这一秒，每秒最多一批；任务结束时发出全部。
        let points = if last {
            self.metrics.take(None)
        } else {
            self.metrics.take_due(clock::monotonic_ms())
        };
        if !points.is_empty() {
            self.telemetry.send_metrics(MetricBatch {
                task_id: self.task_id.clone(),
                attempt: self.attempt,
                points,
                dropped_points: 0,
                // A1 期间不分配序号（#1166 A2 再补）。
                seq: 0,
            });
        }
    }

    fn flush_lines(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let mut pending = std::mem::take(&mut self.pending);
        self.pending_bytes = 0;
        // 按读到的先后（单调时钟）排，不按 Agent 时间：Agent 时间往回跳时，跳变之后的行不会排到之前的行前面。
        pending.sort_by_key(|p| p.monotonic_ms);
        let lines = pending
            .into_iter()
            .map(|p| {
                self.seq += 1;
                LogLine {
                    seq: self.seq,
                    time_unix_ms: p.time_unix_ms,
                    monotonic_ms: p.monotonic_ms,
                    source: p.source.into(),
                    level: p.level.into(),
                    text: p.text,
                    before: p.before,
                    after: p.after,
                    continues_previous: p.continues,
                }
            })
            .collect();
        self.send(agent_message::Body::Logs(LogBatch {
            task_id: self.task_id.clone(),
            attempt: self.attempt,
            lines,
        }));
    }

    fn flush_actions(&mut self) {
        if self.actions.is_empty() {
            return;
        }
        let events = std::mem::take(&mut self.actions);
        self.actions_bytes = 0;
        self.actions_seq += 1;
        self.send(agent_message::Body::Actions(ActionBatch {
            task_id: self.task_id.clone(),
            attempt: self.attempt,
            events,
            seq: self.actions_seq,
        }));
    }

    fn send(&self, body: agent_message::Body) {
        self.telemetry.send(AgentMessage { body: Some(body) });
    }
}
