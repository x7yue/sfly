//! 发往控制面的任务消息的队列（[`Telemetry`]、[`TelemetryReceiver`]）：断线期间排队，日志、指标、动作摘要各有上限。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use prost::Message as _;

use tokio::sync::mpsc;

use crate::metrics::MetricQueue;
use crate::oversize::Sent;
use crate::proto::{ActionSummary, AgentMessage, MetricBatch, agent_message};

/// 发往控制面的任务消息（`TaskStarted` / `LogBatch` / `Progress` / `MetricBatch` / `Notification` / `ActionSummary` /
/// `ActionBatch`）。连接断开期间在通道里排队，重连后按顺序发送：先重发没被 Ack 的结果，排队的消息随后发出
/// （断线期间结束的任务，控制面先收到结果、再收到它排队的日志和指标）。
///
/// - 日志、通知（`Notification`）和动作明细（`ActionBatch`）：排队的字节数合计有上限，超出时丢弃新的日志批次
///   （控制面按序号看到缺口）、新的动作明细批次和通知，其他消息照常排队。上限算的是「还排着、或者已经交给待发通道
///   但还没被传输层取走的字节数」（[`Outgoing`]）：待发通道（`Connection::outbound`）里排着的消息也占着内存，
///   不一起算的话两边各有一份上界，加起来是两份（#739）；
/// - 指标：批次本身放在有界的 [`MetricQueue`] 里（超出时丢弃最早的点），通道里只放一个占位，
///   轮到它时取出最早的指标批次——指标仍按发出顺序排在同一任务的结果之前；
/// - 动作摘要：每个任务最多排着一份（[`Telemetry::send_action_summary`]），通道里放一个占位，轮到它时取出这个任务
///   最新的一份。一份摘要可以有几百 KiB，断线久了也不会越积越多。
#[derive(Clone)]
pub struct Telemetry {
    tx: mpsc::UnboundedSender<Queued>,
    pub(super) queued: Arc<AtomicUsize>,
    pub(super) dropping: Arc<AtomicBool>,
    limit: usize,
    metrics: Arc<Mutex<MetricQueue>>,
    summaries: Summaries,
}

/// 还没发出的动作摘要：任务 ID → 最新的一份。
type Summaries = Arc<Mutex<HashMap<String, ActionSummary>>>;

enum Queued {
    Message(usize, Box<AgentMessage>),
    /// 从 [`MetricQueue`] 取一批。
    Metrics,
    /// 取这个任务最新的一份动作摘要。
    ActionSummary(String),
}

/// 从 [`Telemetry`] 拿出来、要交给传输层的一条消息。
///
/// 日志、通知和动作明细的字节数从排进 [`Telemetry`] 起一直记在排队上限里，到传输层从待发通道（`Connection::outbound`）
/// 把它取走（[`Outgoing::into_message`]）才减：待发通道里的消息仍然占着内存，只把「还没取出队列」算进上限的话，
/// 队列和待发通道各有一份上界，合计是两份（#739）。发送失败、连接关掉时消息被丢弃，一样减掉。
pub struct Outgoing {
    message: AgentMessage,
    held: Option<Held>,
}

/// 还没发出去的字节数，跟着消息走。
struct Held {
    queued: Arc<AtomicUsize>,
    size: usize,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.queued.fetch_sub(self.size, Ordering::SeqCst);
    }
}

impl Outgoing {
    /// 不排进日志的排队上限的消息（心跳、结果、安装进度等）：它们本身很小，也不该因为日志的队列满了被丢掉。
    pub fn plain(message: AgentMessage) -> Self {
        Outgoing {
            message,
            held: None,
        }
    }

    /// 交给 [`Recent`](crate::oversize::Recent) 记一笔用的：编码之后的大小、标准错误里的叫法、属于哪个任务。
    /// 日志、通知和动作明细的字节数在排队时已经算过（[`Held`]），不重算。
    pub(crate) fn sent(&self) -> Sent<'_> {
        let (kind, task) = kind_and_task(&self.message);
        let size = match &self.held {
            Some(held) => held.size,
            None => self.message.encoded_len(),
        };
        Sent { size, kind, task }
    }

    /// 拿出来交给传输层：从这时起不再占用排队上限。
    pub fn into_message(self) -> AgentMessage {
        let Outgoing { message, held } = self;
        drop(held);
        message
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

/// [`Telemetry`] 的接收端（Agent 主循环在连接上逐条发出）。
pub struct TelemetryReceiver {
    rx: mpsc::UnboundedReceiver<Queued>,
    queued: Arc<AtomicUsize>,
    metrics: Arc<Mutex<MetricQueue>>,
    summaries: Summaries,
}

/// 新建一条任务消息通道；`limit` 是最多排队的日志字节数，`metric_limit` 是最多排队的指标点数。
pub fn telemetry(limit: usize, metric_limit: usize) -> (Telemetry, TelemetryReceiver) {
    let (tx, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let metrics = Arc::new(Mutex::new(MetricQueue::new(metric_limit)));
    let summaries = Summaries::default();
    (
        Telemetry {
            tx,
            queued: queued.clone(),
            dropping: Arc::new(AtomicBool::new(false)),
            limit,
            metrics: metrics.clone(),
            summaries: summaries.clone(),
        },
        TelemetryReceiver {
            rx,
            queued,
            metrics,
            summaries,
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
        if limited && size > self.limit {
            // 这一条比整个队列还大，什么时候都排不下：只丢它（前后的消息不受影响），每次都写明（哪一种、哪个任务、多大），
            // 不并进下面「队列满了」的说明，也不动 `dropping`：队列没满，下一次真的满了时那条说明照常写一次。
            eprintln!("{}", oversize_note(&message, size, self.limit));
            return;
        }
        if limited && self.queued.load(Ordering::SeqCst) + size > self.limit {
            if !self.dropping.swap(true, Ordering::SeqCst) {
                // 不说「断线」：连接正常时也会走到这里（转发比发送快、或者一条消息比剩下的空间大），说的是队列满了。
                eprintln!(
                    "telemetry queue is full ({} of {} bytes queued, next message {} bytes): dropping new log lines, action details and notifications until it has room",
                    self.queued.load(Ordering::SeqCst),
                    self.limit,
                    size
                );
            }
            return;
        }
        self.dropping.store(false, Ordering::SeqCst);
        self.queued.fetch_add(size, Ordering::SeqCst);
        if self
            .tx
            .send(Queued::Message(size, Box::new(message)))
            .is_err()
        {
            self.queued.fetch_sub(size, Ordering::SeqCst);
        }
    }

    /// 排队一批指标（超出上限时丢弃最早的点）。
    pub fn send_metrics(&self, batch: MetricBatch) {
        let limit = match self.metrics.lock() {
            Ok(mut queue) => queue.push(batch).then_some(queue.limit()),
            Err(_) => None,
        };
        if let Some(limit) = limit {
            eprintln!(
                "metric queue is full ({limit} points queued while disconnected): dropping the oldest points"
            );
        }
        let _ = self.tx.send(Queued::Metrics);
    }

    /// 排队一份动作摘要。这个任务已经有一份在排队（还没发出）时换成这一份，不再多排：
    /// 先排的那个占位取走的就是最新的一份，所以它仍排在同一任务的结果之前（断线期间结束的任务除外：
    /// 重连后先重发没被 Ack 的结果，排队的消息随后发出）。
    pub fn send_action_summary(&self, summary: ActionSummary) {
        let task_id = summary.task_id.clone();
        let Ok(mut pending) = self.summaries.lock() else {
            return;
        };
        if pending.insert(task_id.clone(), summary).is_none() {
            let _ = self.tx.send(Queued::ActionSummary(task_id));
        }
    }
}

impl TelemetryReceiver {
    pub async fn recv(&mut self) -> Option<Outgoing> {
        loop {
            match self.rx.recv().await? {
                Queued::Message(size, message) => {
                    // 字节数留在这个消息上（[`Outgoing`]），传输层取走时才减。
                    return Some(Outgoing {
                        message: *message,
                        held: Some(Held {
                            queued: self.queued.clone(),
                            size,
                        }),
                    });
                }
                // 占位对应的批次可能已经因为超出上限被丢弃，或者被合并进了更早的一批。
                Queued::Metrics => {
                    let batch = self.metrics.lock().ok().and_then(|mut q| q.pop());
                    if let Some(batch) = batch {
                        return Some(Outgoing::plain(AgentMessage {
                            body: Some(agent_message::Body::Metrics(batch)),
                        }));
                    }
                }
                Queued::ActionSummary(task_id) => {
                    let summary = self
                        .summaries
                        .lock()
                        .ok()
                        .and_then(|mut pending| pending.remove(&task_id));
                    if let Some(summary) = summary {
                        return Some(Outgoing::plain(AgentMessage {
                            body: Some(agent_message::Body::ActionSummary(summary)),
                        }));
                    }
                }
            }
        }
    }
}
