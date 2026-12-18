//! 发往控制面的任务消息的缓冲（[`Telemetry`]、[`TelemetryReceiver`]）：确认才释放，重连从确认点之后重放（#1166）。
//!
//! 连接静默中断时，已经交给 tonic 的遥测随连接一起消失，应用层看不到 HTTP/2 的确认；办法只有一条：**给遥测加
//! 应用层序号，控制面在数据真正写下去之后按序回累计确认（A1，`TelemetryAck`），Agent 把没被确认的留在自己的缓冲里，
//! 重连后从确认点之后重发。**
//!
//! - 缓冲是一条按发出顺序排的队列（[`Entry`]），两个游标：`sent` 是已经交给传输层的条数，`acked` 是从队头释放的
//!   条数。发送循环从 `sent` 取下一条交给传输层，交出去之后 `sent += 1`；收到 `TelemetryAck` 推进水位，从队头
//!   释放（水位只升不降）。没被确认的一条一直留在队里，重连时 `sent = acked`，从头重放。
//! - 序号：日志用 `LogLine.seq`（转发器分配，任务内从 1 递增、跨重连不变）；指标在**入队时**分配（[`MetricQueue`]）；
//!   动作明细在成形时分配（`Forwarder::flush_actions`）；动作摘要也由这里在成形时分配，被新版顶替时沿用最早那份
//!   未确认的序号，水位不会有空洞。控制面按 (任务, 尝试, 流) 回累计水位。
//! - 上限不变：日志、通知和动作明细合计最多排队 `limit` 字节（算的是「还没被确认」的字节数，比今天的「还没被传输层
//!   取走」多出的是 ack 往返那一小段），超出时丢弃新的；指标的有界排队在 [`MetricQueue`] 里（超出时丢弃最早的点），
//!   另外缓冲里按批次排队的指标条目（占位和成形后还没确认的消息）合计最多 [`MAX_METRIC_ENTRIES`] 条，超出时丢弃新
//!   批次（点数计入 `dropped_points`，与 [`MetricQueue`] 丢弃最早的点同一口径），一次写满只警告一次；
//!   动作摘要每个任务排一份，新版顶替旧版。
//! - 按任务累积的表（水位 `watermarks`、摘要序号 `summary_seq`，以及 [`MetricQueue`] 的批次序号）在任务结束（结果被
//!   Ack / Nack，或结果被放弃）且缓冲里没有引用这个任务的条目之后删除，不随任务数增长；任务没结束或缓冲里还有条目时
//!   保留，序号和确认语义不变。
//! - 控制面没声明 `Welcome.telemetry_acks`（旧控制面）时退回今天的行为：交给传输层就释放，不攒、不等一个永远不来的
//!   ack。能力在每次握手时重新判定；从「开」退回「关」时，未确认的内容重放一次之后按今天的口径释放。
//! - `Progress`、`Notification`、`TaskStarted` 和结果不纳入确认：进度每秒覆盖一次（重发旧的比丢掉更糟），通知本来就
//!   尽力而为，`TaskStarted` 已经由 `Hello.running_tasks.started` 承担，结果走 `ledger` + `Ack` 那一套。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};

use prost::Message as _;
use tokio::sync::mpsc;

use crate::metrics::MetricQueue;
use crate::oversize::Sent;
use crate::proto::{ActionSummary, AgentMessage, MetricBatch, TelemetryAck, agent_message};

/// 缓冲里按批次排队的指标条目（还没成形或还没被确认的占位、消息）合计最多多少条（#1375）。
/// 每个任务每秒一批，正常连接下远到不了；断线很久时也不会无限攒占位条目。超出时丢弃新批次。
pub const MAX_METRIC_ENTRIES: usize = 4096;

/// 发往控制面的任务消息（`TaskStarted` / `LogBatch` / `Progress` / `MetricBatch` / `Notification` / `ActionSummary` /
/// `ActionBatch`）。连接断开期间在缓冲里排队，重连后按顺序发出：先重发没被 Ack 的结果，排队的消息随后发出
/// （断线期间结束的任务，控制面先收到结果、再收到它排队的日志和指标）。
///
/// 日志、指标、动作明细和动作摘要按序号确认（[`TelemetryReceiver::acked`]），确认之后才释放；其余消息（`Progress`、
/// `Notification`、`TaskStarted`）交给传输层就释放。控制面没声明 `telemetry_acks` 时全部退回「交给传输层就释放」。
#[derive(Clone)]
pub struct Telemetry {
    shared: Arc<Shared>,
    metrics: Arc<Mutex<MetricQueue>>,
    /// 队列里多了一条时叫醒发送循环。发送端是 [`Telemetry`] 自己的一份：全部丢掉之后通道关闭，
    /// 接收端从空缓冲上醒来、返回 None（[`Notify`] 在 Drop 时不会唤醒，缓冲空时接收端会一直挂着）。
    wake: mpsc::UnboundedSender<()>,
}

/// 发送端和接收端共用的一份缓冲。
struct Shared {
    /// 日志、通知和动作明细合计最多排队多少字节（还没被确认的）。
    limit: usize,
    /// 缓冲里最多有多少条指标条目（占位和成形后还没被确认的）。
    metric_entries_limit: usize,
    buffer: Mutex<Buffer>,
    metrics: Arc<Mutex<MetricQueue>>,
}

struct Buffer {
    entries: VecDeque<Entry>,
    /// 已经从队头释放的条数。
    acked: u64,
    /// 已经交给传输层的条数（从缓冲建立起一直加）。没被确认的留在 `acked` 之后。
    sent: u64,
    /// 还没被确认（或释放）的日志、通知和动作明细的字节数。
    bytes: usize,
    /// 每条连接握手时重新判定：控制面会不会回 `TelemetryAck`。不会时交给传输层就释放。
    confirms: bool,
    /// 每个任务各路遥测的累计水位。
    watermarks: HashMap<Key, Watermarks>,
    /// 动作摘要下一个序号：(task_id, attempt) → 已经分配的最大序号。
    summary_seq: HashMap<Key, u64>,
    /// 还没发出去的动作摘要：任务 → (序号, 最新的一份)。占位被取走时从这里拿。
    summaries: HashMap<Key, (u64, ActionSummary)>,
    /// 正在丢弃：上一次排队的日志 / 通知 / 动作明细因为队列满了被丢弃。一次写满只警告一次，放得下之后再写满才再警告。
    dropping: bool,
    /// 缓冲里还有多少条引用每个任务的条目（带确认键的消息、动作摘要占位、指标占位）。减到 0 且任务已结束
    /// 才删这个任务的水位、摘要序号和指标队列里的序号。
    refs: HashMap<Key, usize>,
    /// 结果已经被最终处置（Ack / Nack / 放弃）的任务；等缓冲引用和指标队列里的批次都处理完再删除。
    ended: HashSet<Key>,
    /// 缓冲里现在的指标条目数（占位、成形后的消息、跳过的占位都算，释放时减一）。
    metric_entries: usize,
    /// 指标条目满了正在丢弃新批次：一次写满只警告一次，接收一批后再写满才再警告。
    metric_full: bool,
}

/// 任务在 Agent 手里的身份：任务 ID 和尝试号。
type Key = (String, u32);

/// 一次释放（[`Buffer::release`]）的结果。
struct Released {
    /// 缓冲里已经没有引用、表已经清理掉的任务键：指标队列里也要删掉它们的表（序号、丢弃计数、结束标记）。
    tasks: Vec<Key>,
    /// 释放掉的已成形的指标批次的点数：归还 [`MetricQueue`] 的点数预算。
    metric_points: usize,
}

/// 一个任务四路遥测的水位：被最终处置到了第几个（任务内从 1 开始）。
#[derive(Default)]
struct Watermarks {
    logs: u64,
    metrics: u64,
    actions: u64,
    summary: u64,
}

/// 一路遥测：日志、指标、动作明细、动作摘要。
#[derive(Clone, Copy)]
enum Stream {
    Logs,
    Metrics,
    Actions,
    Summary,
}

impl Watermarks {
    fn at(&self, stream: Stream) -> u64 {
        match stream {
            Stream::Logs => self.logs,
            Stream::Metrics => self.metrics,
            Stream::Actions => self.actions,
            Stream::Summary => self.summary,
        }
    }
}

/// 一条消息要等哪个水位才释放。
struct Ack {
    task_id: String,
    attempt: u32,
    stream: Stream,
    seq: u64,
}

/// 缓冲里的一条。占位（指标、动作摘要）轮到它时才成形，成形之后和普通消息一样留着等确认。
struct Entry {
    kind: Kind,
    /// 是不是指标条目（占位、成形的指标消息、跳过的指标占位），用来算 [`MAX_METRIC_ENTRIES`]。
    metric: bool,
    /// 这条条目引用的任务键（带确认键的消息、动作摘要占位、指标占位）；跳过或释放时据此减引用。
    key: Option<Key>,
    /// 编码之后的字节数（占位成形的时才知道，先记 0）。
    size: usize,
    /// 算进排队上限的字节数（只有日志、通知和动作明细算）。
    counted: usize,
    /// 要等哪一个水位才释放；None 表示交给传输层就释放（`Progress`、`Notification`、`TaskStarted`）。
    ack: Option<Ack>,
}

enum Kind {
    Message(Arc<AgentMessage>),
    /// 从 [`MetricQueue`] 取 (任务, 尝试, 序号) 对应的那一次 `push` 的批次（#1382：占位和槽位按序号一一对应）。
    Metrics(u64),
    /// 取这个任务最新的一份动作摘要；占位在它成形之前不会被顶替掉（沿用同一个序号）。
    Summary(Key),
    /// 轮到时已经没有内容的占位（指标被丢弃、摘要被顶替）：跳过，位置照样前进。
    Skip,
}

impl Entry {
    fn message(message: AgentMessage, counted: usize, ack: Option<Ack>) -> Self {
        let key = ack.as_ref().map(|ack| (ack.task_id.clone(), ack.attempt));
        let size = message.encoded_len();
        Self {
            kind: Kind::Message(Arc::new(message)),
            metric: false,
            key,
            size,
            counted,
            ack,
        }
    }

    fn placeholder(kind: Kind, key: Key) -> Self {
        let metric = matches!(kind, Kind::Metrics(_));
        Self {
            kind,
            metric,
            key: Some(key),
            size: 0,
            counted: 0,
            ack: None,
        }
    }
}

impl Buffer {
    /// 把一条条目放进缓冲；它引用的任务键在水位、摘要序号里留到它释放。
    fn push_entry(&mut self, entry: Entry) {
        if let Some(key) = &entry.key {
            *self.refs.entry(key.clone()).or_insert(0) += 1;
        }
        self.entries.push_back(entry);
    }

    /// 缓冲里少了一条引用这个任务的条目；引用减到 0 且任务已经结束就删掉这个任务的表，
    /// 返回被删的任务键（调用方还要删指标队列里的序号）。
    fn drop_ref(&mut self, key: &Key) -> Option<Key> {
        let count = self.refs.get_mut(key)?;
        debug_assert!(*count > 0);
        *count -= 1;
        if *count != 0 {
            return None;
        }
        self.refs.remove(key);
        if self.ended.remove(key) {
            self.forget(key);
            Some(key.clone())
        } else {
            None
        }
    }

    /// 删掉一个任务在缓冲区里的所有表。
    fn forget(&mut self, key: &Key) {
        self.watermarks.remove(key);
        self.summary_seq.remove(key);
        self.summaries.remove(key);
    }

    /// 从队头释放已经确认（或不需要确认、已经发出去）的条目：返回已经清理掉表、指标队列里也要删除序号的任务键，
    /// 以及释放掉的已成形的指标批次的点数（归还 [`MetricQueue`] 的点数预算）。
    fn release(&mut self) -> Released {
        let mut released = Released {
            tasks: Vec::new(),
            metric_points: 0,
        };
        while self.acked < self.sent {
            let Some(entry) = self.entries.front() else {
                break;
            };
            let done = !self.confirms || entry.ack.as_ref().is_none_or(|ack| self.covered(ack));
            if !done {
                break;
            }
            let entry = self.entries.pop_front().expect("队头刚看过");
            self.bytes -= entry.counted;
            if entry.metric {
                self.metric_entries -= 1;
                // 已成形的指标批次点数还在 MetricQueue 的预算里（#1382），释放时归还；跳过的占位没有点数。
                // 占位成形之后才交给传输层，确认 / 发出即释放时不会还是占位。
                if let Kind::Message(message) = &entry.kind
                    && let Some(agent_message::Body::Metrics(batch)) = &message.body
                {
                    released.metric_points += batch.points.len();
                }
                debug_assert!(
                    matches!(&entry.kind, Kind::Message(_) | Kind::Skip),
                    "没成形的占位不会在确认或发送时释放"
                );
            }
            if let Some(key) = &entry.key
                && let Some(key) = self.drop_ref(key)
            {
                released.tasks.push(key);
            }
            self.acked += 1;
        }
        released
    }

    /// 这个水位有没有盖住这一条（控制面最终处置到了它）。
    fn covered(&self, ack: &Ack) -> bool {
        self.watermarks
            .get(&(ack.task_id.clone(), ack.attempt))
            .is_some_and(|watermarks| watermarks.at(ack.stream) >= ack.seq)
    }
}

/// 从 [`Telemetry`] 拿出来、要交给传输层的一条消息。
///
/// 遥测条目在确认之前一直留在缓冲里，交给传输层的是它的一份引用（[`Outgoing::into_message`] 编码时要一份自己的）；
/// 不排进缓冲的消息（心跳、结果、安装进度等）只有这一份，原样移出去，不复制。
pub struct Outgoing {
    message: Arc<AgentMessage>,
    size: usize,
}

impl Outgoing {
    /// 不排进遥测缓冲的消息（心跳、结果、安装进度等）：它们本身很小，也不该因为日志的队列满了被丢掉。
    pub fn plain(message: AgentMessage) -> Self {
        let size = message.encoded_len();
        Self {
            message: Arc::new(message),
            size,
        }
    }

    /// 缓冲里留着的那一条：只复制引用。
    fn shared(message: Arc<AgentMessage>, size: usize) -> Self {
        Self { message, size }
    }

    /// 交给 [`Recent`](crate::oversize::Recent) 记一笔用的：编码之后的大小、标准错误里的叫法、属于哪个任务。
    pub(crate) fn sent(&self) -> Sent<'_> {
        let (kind, task) = kind_and_task(&self.message);
        Sent {
            size: self.size,
            kind,
            task,
        }
    }

    /// 拿出来交给传输层。缓冲里还有引用的（遥测）要复制一份，只有这一份的（心跳、结果）原样移出去。
    pub fn into_message(self) -> AgentMessage {
        match Arc::try_unwrap(self.message) {
            Ok(message) => message,
            Err(shared) => (*shared).clone(),
        }
    }
}

/// 消息在标准错误里的叫法，和它属于哪个任务（没有任务时为空）。不带任何内容。
fn kind_and_task(message: &AgentMessage) -> (&'static str, &str) {
    match &message.body {
        Some(agent_message::Body::Hello(_)) => ("hello", ""),
        Some(agent_message::Body::Heartbeat(_)) => ("heartbeat", ""),
        Some(agent_message::Body::Started(started)) => ("task started", started.task_id.as_str()),
        Some(agent_message::Body::Logs(batch)) => ("log lines", batch.task_id.as_str()),
        Some(agent_message::Body::Progress(progress)) => ("progress", progress.task_id.as_str()),
        Some(agent_message::Body::Result(result)) => ("result", result.task_id.as_str()),
        Some(agent_message::Body::Install(status)) => ("install status", status.task_id.as_str()),
        Some(agent_message::Body::Metrics(batch)) => ("metrics", batch.task_id.as_str()),
        Some(agent_message::Body::Notification(notification)) => {
            ("notification", notification.task_id.as_str())
        }
        Some(agent_message::Body::ActionSummary(summary)) => {
            ("action summary", summary.task_id.as_str())
        }
        Some(agent_message::Body::Actions(batch)) => ("action details", batch.task_id.as_str()),
        // #1215：开发包清单只在 Welcome 要求后发，这条分支在 PR1 还不会走到，单列出来保证 match 穷尽。
        Some(agent_message::Body::DevPackages(_)) => ("dev packages", ""),
        // #287：主机快照不属于任何任务。
        Some(agent_message::Body::HostSnapshot(_)) => ("host snapshot", ""),
        None => ("message", ""),
    }
}

/// 这条消息成形时就确定了序号的那几路：日志取这一批里最大的行号，动作明细取批次自己的序号。
/// 指标和动作摘要轮到发的时候才成形，序号那时才定。
fn stream_ack(message: &AgentMessage) -> Option<Ack> {
    match &message.body {
        Some(agent_message::Body::Logs(batch)) => Some(Ack {
            task_id: batch.task_id.clone(),
            attempt: batch.attempt,
            stream: Stream::Logs,
            seq: batch.lines.iter().map(|line| line.seq).max()?,
        }),
        Some(agent_message::Body::Actions(batch)) => Some(Ack {
            task_id: batch.task_id.clone(),
            attempt: batch.attempt,
            stream: Stream::Actions,
            seq: batch.seq,
        }),
        _ => None,
    }
}

/// [`Telemetry`] 的接收端（Agent 主循环在连接上逐条发出）。
pub struct TelemetryReceiver {
    shared: Arc<Shared>,
    metrics: Arc<Mutex<MetricQueue>>,
    /// 发送端的唤醒（[`Telemetry::wake`]）：全部发送端丢掉之后返回 None，空的缓冲才不会把接收端永远挂住。
    wake: mpsc::UnboundedReceiver<()>,
}

/// 新建一条任务消息通道；`limit` 是最多排队的日志、通知和动作明细的字节数，`metric_limit` 是最多排队的指标点数。
pub fn telemetry(limit: usize, metric_limit: usize) -> (Telemetry, TelemetryReceiver) {
    telemetry_inner(limit, metric_limit, MAX_METRIC_ENTRIES)
}

#[cfg(test)]
pub(super) fn telemetry_with_metric_entries(
    limit: usize,
    metric_limit: usize,
    metric_entries: usize,
) -> (Telemetry, TelemetryReceiver) {
    telemetry_inner(limit, metric_limit, metric_entries)
}

fn telemetry_inner(
    limit: usize,
    metric_limit: usize,
    metric_entries_limit: usize,
) -> (Telemetry, TelemetryReceiver) {
    let metrics = Arc::new(Mutex::new(MetricQueue::new(metric_limit)));
    let shared = Arc::new(Shared {
        limit,
        metric_entries_limit,
        metrics: metrics.clone(),
        buffer: Mutex::new(Buffer {
            entries: VecDeque::new(),
            acked: 0,
            sent: 0,
            bytes: 0,
            confirms: false,
            watermarks: HashMap::new(),
            summary_seq: HashMap::new(),
            summaries: HashMap::new(),
            dropping: false,
            refs: HashMap::new(),
            ended: HashSet::new(),
            metric_entries: 0,
            metric_full: false,
        }),
    });
    let (wake, woke) = mpsc::unbounded_channel();
    (
        Telemetry {
            shared: shared.clone(),
            metrics: metrics.clone(),
            wake,
        },
        TelemetryReceiver {
            shared,
            metrics,
            wake: woke,
        },
    )
}

/// 丢掉一条比整个队列还大的消息时写进标准错误的一行：哪一种、哪个任务、多大。不带消息的内容
/// （日志行、通知、动作明细里可能有 secret 值）。
pub(super) fn oversize_note(message: &AgentMessage, size: usize, limit: usize) -> String {
    let (kind, task_id) = kind_and_task(message);
    format!(
        "telemetry message ({kind}) of task {task_id} is {size} bytes, larger than the whole queue ({limit} bytes): dropping this one message; the ones before and after it are not affected"
    )
}

impl Telemetry {
    pub fn send(&self, message: AgentMessage) {
        let size = message.encoded_len();
        let limited = matches!(
            message.body,
            Some(
                agent_message::Body::Logs(_)
                    | agent_message::Body::Notification(_)
                    | agent_message::Body::Actions(_)
            )
        );
        let ack = stream_ack(&message);
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        let counted = if limited { size } else { 0 };
        if limited && size > self.shared.limit {
            // 这一条比整个队列还大，什么时候都排不下：只丢它（前后的消息不受影响），每次都写明（哪一种、哪个任务、多大），
            // 不并进下面「队列满了」的说明，也不动 `dropping`：队列没满，下一次真的满了时那条说明照常写一次。
            eprintln!("{}", oversize_note(&message, size, self.shared.limit));
            return;
        }
        if limited && buffer.bytes + size > self.shared.limit {
            let queued = buffer.bytes;
            if !buffer.dropping {
                buffer.dropping = true;
                // 不说「断线」：连接正常时也会走到这里（转发比确认快、或者一条消息比剩下的空间大），说的是队列满了。
                eprintln!(
                    "telemetry queue is full ({queued} of {} bytes queued, next message {size} bytes): dropping new log lines, action details and notifications until it has room",
                    self.shared.limit
                );
            }
            return;
        }
        buffer.dropping = false;
        buffer.bytes += counted;
        buffer.push_entry(Entry::message(message, counted, ack));
        drop(buffer);
        let _ = self.wake.send(());
    }

    /// 排队一批指标（超出上限时丢弃最早的点）。序号在这里分配：断线期间成形、排队，重放时序号不变。
    /// 缓冲里的指标条目到了 [`MAX_METRIC_ENTRIES`] 时丢弃新到的批次（点数据计入 `dropped_points`），不分配序号。
    pub fn send_metrics(&self, batch: MetricBatch) {
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        let Ok(mut queue) = self.metrics.lock() else {
            return;
        };
        if buffer.metric_entries >= self.shared.metric_entries_limit {
            let points = batch.points.len() as u64;
            if points > 0 {
                queue.drop_points(&batch.task_id, batch.attempt, points);
            }
            if !buffer.metric_full {
                buffer.metric_full = true;
                eprintln!(
                    "metric buffer is full ({} metric batches queued): dropping new metric batches until it has room",
                    self.shared.metric_entries_limit
                );
            }
            return;
        }
        let key = (batch.task_id.clone(), batch.attempt);
        let pushed = queue.push(batch);
        if pushed.warn {
            eprintln!(
                "metric queue is full ({} points queued while disconnected): dropping the oldest points",
                queue.limit()
            );
        }
        buffer.metric_full = false;
        buffer.metric_entries += 1;
        buffer.push_entry(Entry::placeholder(Kind::Metrics(pushed.seq), key));
        drop(queue);
        drop(buffer);
        let _ = self.wake.send(());
    }

    /// 排队一份动作摘要。这个任务已经有一份在排队（还没发出）时换成这一份，沿用它的序号，不再多排：
    /// 先排的那个占位取走的就是最新的一份，所以它仍排在同一任务的结果之前（断线期间结束的任务除外：
    /// 重连后先重发没被 Ack 的结果，排队的消息随后发出）。已经发出去的那一份没法换，新版拿一个新序号，
    /// 水位推进到新版时两份一起释放。
    pub fn send_action_summary(&self, summary: ActionSummary) {
        let key = (summary.task_id.clone(), summary.attempt);
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        if let Some((_, pending)) = buffer.summaries.get_mut(&key) {
            *pending = summary;
            return;
        }
        let seq = {
            let next = buffer.summary_seq.entry(key.clone()).or_insert(0);
            *next += 1;
            *next
        };
        buffer.summaries.insert(key.clone(), (seq, summary));
        buffer.push_entry(Entry::placeholder(Kind::Summary(key.clone()), key));
        drop(buffer);
        let _ = self.wake.send(());
    }

    /// 还没被确认（或释放）的日志、通知和动作明细的字节数。
    #[cfg(test)]
    pub(super) fn queued(&self) -> usize {
        self.shared
            .buffer
            .lock()
            .map(|buffer| buffer.bytes)
            .unwrap_or_default()
    }

    /// 是不是正在因为队列满了丢弃新的日志 / 通知 / 动作明细。
    #[cfg(test)]
    pub(super) fn dropping(&self) -> bool {
        self.shared
            .buffer
            .lock()
            .map(|buffer| buffer.dropping)
            .unwrap_or_default()
    }
}

impl Telemetry {
    /// 任务的结果已经被最终处置（Ack / Nack，或结果被放弃）：标记任务结束，缓冲和指标队列里没有它的引用/批次后
    /// 删掉按它累积的表。
    pub fn task_ended(&self, task_id: &str, attempt: u32) {
        self.shared.task_ended(task_id, attempt);
    }
}

#[cfg(test)]
impl Shared {
    pub(super) fn table_sizes(&self) -> (usize, usize, usize, usize, usize) {
        let buffer = self.buffer.lock().unwrap();
        let metrics = self.metrics.lock().unwrap();
        let (seqs, _) = metrics.table_sizes();
        (
            buffer.watermarks.len(),
            buffer.summary_seq.len(),
            buffer.summaries.len(),
            buffer.metric_entries,
            seqs,
        )
    }
    pub(super) fn metric_full(&self) -> bool {
        self.buffer.lock().unwrap().metric_full
    }
    pub(super) fn metric_dropped(&self) -> usize {
        self.metrics.lock().unwrap().table_sizes().1
    }
    pub(super) fn metric_discarded(&self) -> u64 {
        self.metrics.lock().unwrap().discarded()
    }
}

impl Shared {
    /// 缓冲释放了一批条目：先归还释放掉的已成形的指标批次的点数，再删掉已经没有引用的任务的指标表
    /// （序号、丢弃计数、结束标记）。调用时持有缓冲锁，锁顺序保持 缓冲 → 指标。
    fn release_metrics(&self, released: Released) {
        if released.metric_points == 0 && released.tasks.is_empty() {
            return;
        }
        if let Ok(mut queue) = self.metrics.lock() {
            queue.release_points(released.metric_points);
            for key in &released.tasks {
                queue.forget(key);
            }
        }
    }

    /// 任务结束：给缓冲和指标队列各留一个结束标记；缓冲里没有任何引用它的条目（包括还没取走的指标占位）
    /// 时当场删表。
    fn task_ended(&self, task_id: &str, attempt: u32) {
        let key = (task_id.to_string(), attempt);
        let Ok(mut buffer) = self.buffer.lock() else {
            return;
        };
        let mut metrics = self.metrics.lock().ok();
        if let Some(queue) = metrics.as_mut() {
            queue.task_ended(&key);
        }
        if buffer.refs.contains_key(&key) {
            buffer.ended.insert(key);
        } else {
            buffer.forget(&key);
            if let Some(queue) = metrics.as_mut() {
                queue.forget(&key);
            }
        }
    }
}

impl TelemetryReceiver {
    /// 连上之后调用（收到 `Welcome` 时）：`confirms` 是这条连接上控制面会不会回 `TelemetryAck`
    /// （`Welcome.telemetry_acks`）。每次握手重新判定；`sent` 回到 `acked`，没被确认的内容从确认点之后重放。
    pub fn connected(&mut self, confirms: bool) {
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        buffer.confirms = confirms;
        buffer.sent = buffer.acked;
    }

    /// 控制面回的累计水位：每个任务每一路只前进不后退，盖住的条目从队头释放。
    pub fn acked(&mut self, ack: &TelemetryAck) {
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        for streams in &ack.streams {
            let key = (streams.task_id.clone(), streams.attempt);
            // 只更新还在缓冲里（或有水位记录）的任务：已经清理掉的任务、不认识的键不再建表。
            if !buffer.watermarks.contains_key(&key) && !buffer.refs.contains_key(&key) {
                continue;
            }
            let watermarks = buffer.watermarks.entry(key).or_default();
            watermarks.logs = watermarks.logs.max(streams.logs);
            watermarks.metrics = watermarks.metrics.max(streams.metrics);
            watermarks.actions = watermarks.actions.max(streams.actions);
            watermarks.summary = watermarks.summary.max(streams.summary);
        }
        let released = buffer.release();
        drop(buffer);
        self.shared.release_metrics(released);
    }

    /// 取下一条要交给传输层的消息。不推进 `sent`：交出去之后再 [`sent`](Self::sent)，
    /// 发送失败（连接断了）时不推进，下一条连接接着从这里发。
    ///
    /// 所有发送端都没了、缓冲也空了时返回 None（只有测试里会走到；Agent 自己一直持有发送端）。
    pub async fn next(&mut self) -> Option<Outgoing> {
        loop {
            if let Some(outgoing) = self.take() {
                // 取走一条之后把已经积下的唤醒令牌排空：发送端每发一条就放一枚，接收端只在缓冲取空时才收一枚，
                // 一次积下很多条时令牌会越积越多（#1372）。排空是安全的：有内容时下一轮 take 先取到，
                // 真取空了再停在 recv 上等新的令牌。
                while self.wake.try_recv().is_ok() {}
                return Some(outgoing);
            }
            // 发送端全部丢掉之后通道关闭：再看一眼缓冲，没有内容就把 None 交回去，不会在空缓冲上永远等着。
            if self.wake.recv().await.is_none() {
                return self.take();
            }
        }
    }

    /// 还积在唤醒通道里没被取走的令牌数（测试用）。
    #[cfg(test)]
    pub(super) fn wake_tokens(&self) -> usize {
        self.wake.len()
    }

    #[cfg(test)]
    pub(super) fn table_sizes(&self) -> (usize, usize, usize, usize, usize) {
        self.shared.table_sizes()
    }

    #[cfg(test)]
    pub(super) fn metric_full(&self) -> bool {
        self.shared.metric_full()
    }

    #[cfg(test)]
    pub(super) fn metric_dropped(&self) -> usize {
        self.shared.metric_dropped()
    }

    #[cfg(test)]
    pub(super) fn metric_discarded(&self) -> u64 {
        self.shared.metric_discarded()
    }

    /// 任务的结果已经被最终处置（Ack / Nack，或结果被放弃）：标记任务结束，缓冲和指标队列里没有它的引用/批次后
    /// 删掉按它累积的表。
    pub fn task_ended(&mut self, task_id: &str, attempt: u32) {
        self.shared.task_ended(task_id, attempt);
    }

    /// 这一条已经交给传输层：`sent` 前进一格。
    pub fn sent(&mut self) {
        let Ok(mut buffer) = self.shared.buffer.lock() else {
            return;
        };
        buffer.sent += 1;
        let released = buffer.release();
        drop(buffer);
        self.shared.release_metrics(released);
    }

    /// 从 `sent` 取下一条；占位没有内容时跳过（位置照样前进）。
    fn take(&self) -> Option<Outgoing> {
        let mut buffer = self.shared.buffer.lock().ok()?;
        loop {
            let index = usize::try_from(buffer.sent - buffer.acked).ok()?;
            enum Next {
                Message(Arc<AgentMessage>, usize),
                Metrics(Option<Key>, u64),
                Summary(Key),
                Empty,
            }
            let next = {
                let entry = buffer.entries.get(index)?;
                match &entry.kind {
                    Kind::Message(message) => Next::Message(message.clone(), entry.size),
                    Kind::Metrics(seq) => Next::Metrics(entry.key.clone(), *seq),
                    Kind::Summary(key) => Next::Summary(key.clone()),
                    Kind::Skip => Next::Empty,
                }
            };
            match next {
                Next::Message(message, size) => {
                    return Some(Outgoing::shared(message, size));
                }
                Next::Metrics(slot_key, seq) => {
                    // 按占位自己的 (task_id, attempt, seq) 取那一次 push 的槽位（#1382）：被别的任务超限丢空、
                    // 甚至整个丢掉的批次不会错配到别的占位上。
                    let batch = slot_key.as_ref().and_then(|key| {
                        self.metrics
                            .lock()
                            .ok()
                            .and_then(|mut queue| queue.pop(key, seq))
                    });
                    if let Some(batch) = batch {
                        if let Some(slot_key) = &slot_key {
                            debug_assert_eq!(buffer.entries[index].key.as_ref(), Some(slot_key));
                            debug_assert_eq!(
                                (&batch.task_id, batch.attempt, batch.seq),
                                (&slot_key.0, slot_key.1, seq),
                                "取出的批次必须是这个占位自己那一次 push 的"
                            );
                        }
                        let message = Arc::new(AgentMessage {
                            body: Some(agent_message::Body::Metrics(batch.clone())),
                        });
                        let size = message.encoded_len();
                        let key = (batch.task_id.clone(), batch.attempt);
                        let entry = &mut buffer.entries[index];
                        entry.ack = Some(Ack {
                            task_id: batch.task_id.clone(),
                            attempt: batch.attempt,
                            stream: Stream::Metrics,
                            seq: batch.seq,
                        });
                        debug_assert_eq!(entry.key.as_ref(), Some(&key));
                        entry.size = size;
                        entry.kind = Kind::Message(message.clone());
                        return Some(Outgoing::shared(message, size));
                    }
                }
                Next::Summary(key) => {
                    if let Some((seq, summary)) = buffer.summaries.remove(&key) {
                        let message = Arc::new(AgentMessage {
                            body: Some(agent_message::Body::ActionSummary(ActionSummary {
                                seq,
                                ..summary
                            })),
                        });
                        let size = message.encoded_len();
                        let entry = &mut buffer.entries[index];
                        entry.ack = Some(Ack {
                            task_id: key.0.clone(),
                            attempt: key.1,
                            stream: Stream::Summary,
                            seq,
                        });
                        entry.size = size;
                        entry.kind = Kind::Message(message.clone());
                        return Some(Outgoing::shared(message, size));
                    }
                }
                Next::Empty => {}
            }
            // 占位轮到时已经没有内容（指标被丢弃、摘要被顶替）：跳过它，位置照样前进。
            let key = buffer.entries[index].key.take();
            buffer.entries[index].kind = Kind::Skip;
            let mut released = Released {
                tasks: Vec::new(),
                metric_points: 0,
            };
            if let Some(key) = key
                && let Some(key) = buffer.drop_ref(&key)
            {
                released.tasks.push(key);
            }
            buffer.sent += 1;
            let more = buffer.release();
            released.tasks.extend(more.tasks);
            released.metric_points += more.metric_points;
            self.shared.release_metrics(released);
        }
    }
}
