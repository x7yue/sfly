//! 任务日志与进度的转发（docs/ARCHITECTURE.md §5.4）。
//!
//! 执行器的标准输出、标准错误（包括继承了它们的子进程）和 SDK 写入的事件管道 `events.fifo`（[`EventsPipe`]，ADR 0015）
//! 合并成同一条日志流：每行分配任务内递增的序号，批量（约每 100 毫秒一批，一批最多 [`MAX_BATCH_LINES`] 行、[`MAX_BATCH_BYTES`] 字节）
//! 以 `LogBatch` 发往控制面。
//!
//! - 标准输出 → 来源 stdout、级别 info；标准错误 → 来源 stderr、级别 error；
//! - 事件管道里的 `{"type":"log"}` → 来源 sdk、级别取 SDK 记录的级别；消息超过 [`MAX_LINE_BYTES`] 字节时和标准输出的超长行一样
//!   拆成几条、每条带上下文（[`LineSplitter::split_whole`]）；一行超过 [`MAX_EVENT_LINE_BYTES`] 字节整行丢弃，
//!   Agent 写一行警告（来源 agent、级别 warn）说明丢了多少字节、丢的是哪一种事件（[`EventKind`](events::EventKind)）、后果是什么；
//! - 任务执行中途 Agent 时间跳变（[`crate::time_jump`]）→ Agent 自己写一行提示，来源 agent、级别 warn；
//! - `{"type":"progress"}` 只保留最新值，每个任务每秒最多发一次 `Progress`，任务结束前补发最后一次；
//! - `{"type":"metric"}` 按「序列（指标名 + 标签）× 单调时钟秒」合并（[`crate::metrics`]），每个任务每秒最多发一批 `MetricBatch`，
//!   任务结束前发完；
//! - `{"type":"notify"}`（`ctx.notify`，ADR 0020）先发出已经读到的日志，再把这一行原文放进 `Notification` 转给控制面，
//!   Agent 不解析消息内容；
//! - `{"type":"action_summary"}`（`ctx.action`、`ctx.mark` 的摘要，规格 #345，格式见 sdk/python/src/sfly/context.py）：
//!   和进度一样只保留最新一份，每个任务每秒最多发一次 `ActionSummary`（这一行原文，Agent 不解析内容），
//!   任务结束前补发最后一份；断线期间每个任务只排队最新的一份（[`Telemetry::send_action_summary`]）。
//!   摘要不超过 [`MAX_EVENT_LINE_BYTES`] 时整行转发，超过时整份丢弃，控制面上的摘要停在之前的一份（[`read_events`]）；
//! - `{"type":"action_start"}`、`{"type":"action_end"}`、`{"type":"mark"}`（动作和标记的明细，规格 #345）：解析成
//!   `ActionEvent`，和日志一样约每 100 毫秒一批（一批最多 [`MAX_BATCH_ACTIONS`] 个、[`MAX_BATCH_BYTES`] 字节）以 `ActionBatch` 转发，
//!   任务结束前发完；
//!   同一批内按事件管道里的先后排列，不按单调时钟重排（补发的 `action_start` 时间早，但紧挨着它的 `action_end`），
//!   `fields` 保持 SDK 写的先后（[`Fields`](events::Fields)）；缺必需字段、`result` 不认识的行和别的不认识的内容一样记成一行 SDK 日志。
//!   断线期间排队的批次和日志一样有字节数上限（[`Telemetry::send`]）。
//!
//! 每行和每次进度带两个时间（ADR 0018）：Agent 时间（SDK 事件取 SDK 记录的时间，其余取读到的时刻），以及读到它时的
//! 单调时钟读数（每次读取读一次时钟），控制面据此折算出控制面时间；动作明细的单调时钟读数优先取 SDK 写的 `mono`
//! （[`detail`](events::detail)）。
//! 同一批内按单调时钟读数排序后再编号，所以不同来源的行大致按读到的先后排列，Agent 时间跳变也不打乱顺序；
//! 同一来源内保持写入顺序。
//! 标准输出 / 标准错误的原始内容同时写到工作目录的 `stdout.log` / `stderr.log`，每个文件 8 MiB，超过后改名为 `.1`
//! 再新建（[`lines`] 里的 `LogCopy`）；失败消息里的标准错误尾部取自内存（[`Pump::finish`]）。
//!
//! 读出、还没转发的内容有上限（[`LINE_CHUNKS`]、[`EVENT_CHUNKS`]，事件管道另外按字节限在 [`EVENT_CHUNK_BYTES`]）：
//! 转发跟不上时暂停读取，管道写满后节点的写入等待，不丢日志，Agent 内存不随节点的输出量增长（#75、#739）。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncRead;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::metrics::Merger;
use crate::proto::{AssignTask, LogLevel, LogSource};
use crate::time_jump;

use events::read_events;
use forwarder::{Forwarder, Latest, Throttle};
use lines::read_pipe;

/// 发送一批日志、检查进度与指标的间隔。
const TICK: Duration = Duration::from_millis(100);
/// 同一任务两次进度上报（动作摘要也一样）的最小间隔。
const LATEST_INTERVAL: Duration = Duration::from_secs(1);
/// 读出、还没处理的事件管道内容最多排这么多块（每块不超过一次读取的 64 KiB 加上跨块的不完整行，一行不超过 [`MAX_EVENT_LINE_BYTES`]）。
const EVENT_CHUNKS: usize = 16;
/// 读取事件管道时一次读这么多字节（[`read_events`]）。
const EVENT_READ_BYTES: usize = 64 * 1024;
/// 从事件管道读出来、还没处理完的字节数合计的上限（[`read_events`]）：到了这个数就不再读管道，管道写满后节点的写入等待。
/// 块数有上限（[`EVENT_CHUNKS`]）拦不住一行的长度：读完的一行整行成为一块，一行可以到 [`MAX_EVENT_LINE_BYTES`]，
/// 16 块就是 64 MiB（#739 实测：处理 4 MiB 的行跟不上时读这边攒了 48–72 MiB）。
/// 留出 [`MAX_EVENT_LINE_BYTES`] 的两倍：一整行排着的时候下一行还有地方排，读取和处理想得起来；再小的话一行挨一行写时
/// 每块都要等，读取跟着写入的节奏走走停停。
///
/// 和 [`MAX_EVENT_LINE_BYTES`] 的关系是必须成立的：读取按块的大小扣这里的预算，一块最多是一整行加上同一次读取里
/// 排在它前后的完整行（[`EVENT_READ_BYTES`]），所以这里不能小于 `MAX_EVENT_LINE_BYTES + EVENT_READ_BYTES`；
/// 许可数超过总量时 tokio 不报错、一直等下去，[`read_events`] 里按这个关系断言。
const EVENT_CHUNK_BYTES: usize = 2 * MAX_EVENT_LINE_BYTES;
/// 读出、还没处理的标准输出 / 标准错误最多排这么多块（每块是一次读取拆出的行，不超过 16 KiB 加上跨块的不完整行）。
const LINE_CHUNKS: usize = 16;
/// 标准输出 / 标准错误一行的最大字节数；更长的行被拆成多行。事件管道里的日志（SDK 日志的消息、不认识的内容）也一样，
/// 一条超过它就拆成几条（[`LineSplitter::split_whole`]）。
const MAX_LINE_BYTES: usize = 64 * 1024;
/// 事件管道一行的最大字节数（含 JSON 的引号和转义）；更长的一行整行丢弃，Agent 写一行警告日志说明丢了多少字节、丢的是哪一种事件
/// （[`read_events`]、[`Forwarder::dropped_line`]）。
/// 不丢的话，一行没有换行的内容会让 `read_events` 的缓冲区一直涨，Agent 的内存跟着节点写的量走；一行日志整条发给控制面，
/// 也会超过网关一条消息的上限（80 MiB，#674）。
///
/// 这个数够不够用要看动作摘要（SDK 能写出的最长的一行）：摘要里每种动作名称一项，名称的种类没有上限的时候（#726 之前的 SDK），
/// 名称每种都在文档上限以内（64 个字符）、种类够多（约 2.5 万种，审查实测）就超过 4 MiB，这时整份摘要被丢弃，
/// 控制面上的摘要停在之前的一份，警告里写明丢的是动作摘要；名称的种类有上限、摘要有字节上界之后
/// （#726：名称最多 1000 种，一份摘要序列化之后不超过 1 MiB），新的 SDK 写的摘要碰不到这个上限，4 MiB 够用。
/// 旧的 SDK、不经 SDK 写事件的节点写出的摘要（列满的三个列表、名称取到传输余量、全是 3 字节的字符时约 16 MiB）超过它，那样的一行被丢弃。
/// 读取这边攒着的一行因此不超过它；读到、还没处理完的块按字节限在 [`EVENT_CHUNK_BYTES`]（#739），
/// 加上正在读的这一行，读这边的内存有一个合计的上界。
const MAX_EVENT_LINE_BYTES: usize = 4 * 1024 * 1024;
/// 一行被拆开时，每一段带的上下文（前一段的结尾、后一段的开头，只用来打码，见 `LogLine.before` / `after`）最多这么多字节。
/// 每种写法的长度都不超过它的 secret 值，跨在拆分处也认得出。
pub const SPLIT_CONTEXT_BYTES: usize = 16 * 1024;
/// 一批最多的行数。
const MAX_BATCH_LINES: usize = 1000;
/// 一批最多的动作明细事件数。
const MAX_BATCH_ACTIONS: usize = 1000;
/// 一批日志（或一批动作明细）攒到这么多字节就发出，不等条数、也不等下一个 [`TICK`]。只按条数限批的话，每个事件都在上限以内，
/// 一批也能比 Agent 自己的排队上限（[`DEFAULT_TELEMETRY_QUEUE_BYTES`]）还大，连接正常、队列是空的时候也被整批丢掉
/// （[`Telemetry::send`]）。这个数是队列上限的 1/32：一批的大小最多是它加上最后一条（标准输出 / 标准错误的一行不超过
/// [`MAX_LINE_BYTES`] 加两段上下文，输出不是合法的 UTF-8 时有损转换最坏是 3 倍，约 300 KiB；动作明细一条最多约 224 KiB
/// （SDK 能发出的最长的事件：名称、8 个字段的键和值、失败原因都取到传输上限，3 字节的字符；全是 4 字节的字符时约 298 KiB）），
/// 远在队列上限以内，队列是空的时候没有一批因为大小被丢掉，
/// 断线时队列里也能排下几十批；也让控制面一次处理的一批、网关一次收的一条消息有个上界（几 MiB），不随节点写得多快而变大。
/// 再小的话批太碎（一个节点每秒写几百 MiB 时每秒上百批），再大就接近队列上限。
///
/// 例外：不经 SDK 写事件才会有比这个数大的动作明细（SDK 发不出，事件管道的一行可以到 [`MAX_EVENT_LINE_BYTES`]）：这样的一条
/// **自己成一批**，攒着的先发出去（[`Forwarder::push_action`]），前面正常的事件不受它影响；它自己比队列上限还大时只丢它，
/// 并在标准错误里写明（[`Telemetry::send`]）。日志行不会比一批大：标准输出的超长行、事件管道里的一条日志超过 [`MAX_LINE_BYTES`]
/// 都拆开（[`Forwarder::push_text`]，#674），每拆出一条检查一次要不要发出这一批，一条加上两段上下文约 300 KiB；
/// [`Forwarder::push_pending`] 对日志行有同样的规矩，只是兜底。
const MAX_BATCH_BYTES: usize = 2 * 1024 * 1024;
/// 一行日志编码之后除了文字之外大约占的字节数（序号、两个时间、来源、级别和各字段的标签）：估算一批的大小用。
const LOG_LINE_OVERHEAD: usize = 64;
/// 执行器退出后，等待仍持有标准输出（或事件管道）的后台子进程关闭管道的最长时间。
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// 日志、通知和动作明细排队的字节数的默认上限：连接断开时它们排着等重连，连接正常时是发出之后等确认的缓冲，
/// 同一个上限。算的是「还没被控制面确认」的字节数（[`TelemetryReceiver::acked`]）：控制面不回确认（旧控制面）时
/// 是「还排着、或者已经交给待发通道、但还没被传输层取走」的（#739、#1166）。
pub const DEFAULT_TELEMETRY_QUEUE_BYTES: usize = 64 * 1024 * 1024;

mod channel;
mod events;
mod forwarder;
mod lines;

pub use channel::{Outgoing, Telemetry, TelemetryReceiver, telemetry};
pub use lines::{Line, LineSplitter};

/// SDK 写入结构化事件的命名管道（`SFLY_EVENTS`，ADR 0015）：数据只在内核缓冲区里，读走即释放。
///
/// 在启动执行器之前创建：先以非阻塞方式打开读端，再由 Agent 自己持有一个写端——没有任何写者时
/// 读端读到的是 EOF，持有写端保证执行器打开管道之前不会提前结束；执行器退出后关掉它（[`Pump::finish`]），
/// 其余写者也都关闭后读端读到 EOF。容量调到 `/proc/sys/fs/pipe-max-size`（失败时保持默认）。
pub struct EventsPipe {
    reader: Box<dyn AsyncRead + Unpin + Send>,
    /// Agent 自己持有的写端（只为保持管道打开，从不写入）。
    writer: Box<dyn Send>,
}

impl EventsPipe {
    /// 在 `path` 创建命名管道（已存在的同名文件先删除）并打开两端。
    #[cfg(unix)]
    pub fn create(path: &Path) -> std::io::Result<EventsPipe> {
        use nix::sys::stat::Mode;
        use tokio::net::unix::pipe;

        match std::fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        nix::unistd::mkfifo(path, Mode::S_IRUSR | Mode::S_IWUSR).map_err(std::io::Error::from)?;
        let reader = pipe::OpenOptions::new().open_receiver(path)?;
        let writer = pipe::OpenOptions::new().open_sender(path)?;
        #[cfg(target_os = "linux")]
        grow_pipe(&reader);
        Ok(EventsPipe {
            reader: Box::new(reader),
            writer: Box::new(writer),
        })
    }

    #[cfg(not(unix))]
    pub fn create(_path: &Path) -> std::io::Result<EventsPipe> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "named pipes are only supported on Unix",
        ))
    }
}

/// 把管道容量调到非特权进程允许的最大值；失败时保持默认（64 KiB）。
#[cfg(target_os = "linux")]
fn grow_pipe(fd: &impl std::os::fd::AsFd) {
    use nix::fcntl::{FcntlArg, fcntl};

    let Some(max) = std::fs::read_to_string("/proc/sys/fs/pipe-max-size")
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
    else {
        return;
    };
    let _ = fcntl(fd, FcntlArg::F_SETPIPE_SZ(max));
}

/// 一个任务的日志转发；执行器退出后调用 [`Pump::finish`] 发完剩余的日志和最后一次进度。
pub struct Pump {
    exited: oneshot::Sender<()>,
    handle: JoinHandle<()>,
    /// 事件管道上 Agent 自己的写端，执行器退出时关闭。
    events_writer: Box<dyn Send>,
    /// 标准错误最后的 [`STDERR_TAIL_BYTES`] 字节。
    stderr_tail: Arc<Tail>,
}

/// 失败时附带的标准错误尾部的最大字节数。
pub const STDERR_TAIL_BYTES: usize = 8 * 1024;

/// 内存里保留的一个管道最后几千字节（错误摘要用，不依赖磁盘上的副本，#70）。
#[derive(Default)]
struct Tail(Mutex<Vec<u8>>);

impl Tail {
    fn push(&self, bytes: &[u8]) {
        let Ok(mut tail) = self.0.lock() else { return };
        tail.extend_from_slice(bytes);
        if tail.len() > 2 * STDERR_TAIL_BYTES {
            let excess = tail.len() - STDERR_TAIL_BYTES;
            tail.drain(..excess);
        }
    }

    fn get(&self) -> Vec<u8> {
        let Ok(tail) = self.0.lock() else {
            return Vec::new();
        };
        tail[tail.len().saturating_sub(STDERR_TAIL_BYTES)..].to_vec()
    }
}

impl Pump {
    /// 开始转发：读取标准输出、标准错误和事件管道。`forward_rate` 只在测试中使用：
    /// 转发器每秒最多处理这么多字节的标准输出 / 标准错误 / 事件管道内容（0 = 不限制），模拟转发跟不上节点的输出。
    pub fn start(
        task: &AssignTask,
        stdout: impl AsyncRead + Unpin + Send + 'static,
        stderr: impl AsyncRead + Unpin + Send + 'static,
        events: EventsPipe,
        dir: PathBuf,
        telemetry: Telemetry,
        forward_rate: u64,
    ) -> Pump {
        let EventsPipe {
            reader,
            writer: events_writer,
        } = events;
        let (events_tx, events_rx) = mpsc::channel(EVENT_CHUNKS);
        let event_budget = Arc::new(Semaphore::new(EVENT_CHUNK_BYTES));
        tokio::spawn(read_events(reader, events_tx, event_budget));
        let (lines_tx, lines_rx) = mpsc::channel(LINE_CHUNKS);
        tokio::spawn(read_pipe(
            stdout,
            dir.join("stdout.log"),
            LogSource::Stdout,
            LogLevel::Info,
            lines_tx.clone(),
            None,
        ));
        let stderr_tail = Arc::new(Tail::default());
        tokio::spawn(read_pipe(
            stderr,
            dir.join("stderr.log"),
            LogSource::Stderr,
            LogLevel::Error,
            lines_tx,
            Some(stderr_tail.clone()),
        ));
        let (exited, exited_rx) = oneshot::channel();
        let forwarder = Forwarder {
            task_id: task.task_id.clone(),
            attempt: task.attempt,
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
            throttle: Throttle::new(forward_rate),
            time_jumps: time_jump::Watch::start(),
            too_long: BTreeMap::new(),
        };
        let handle = tokio::spawn(forwarder.run(lines_rx, events_rx, exited_rx));
        Pump {
            exited,
            handle,
            events_writer,
            stderr_tail,
        }
    }

    /// 执行器已退出：关掉 Agent 自己的事件管道写端，读完各个管道（最多等 [`DRAIN_TIMEOUT`]），
    /// 发出剩余日志和最后一次进度。返回标准错误最后的 [`STDERR_TAIL_BYTES`] 字节。
    pub async fn finish(self) -> Vec<u8> {
        drop(self.events_writer);
        let _ = self.exited.send(());
        let _ = self.handle.await;
        self.stderr_tail.get()
    }
}

/// 尚未编号的一行。
struct Pending {
    /// 上下文（`LogLine.before` / `after`）：只有被拆开的超长行的每一段才有，其余是空串。
    before: String,
    after: String,
    /// 这一段接在同一行的前一段后面（`LogLine.continues_previous`）：没有拆开的行、拆开的第一段是 false。
    continues: bool,
    /// Agent 时间。
    time_unix_ms: i64,
    /// 读到这一行（所在的那一块）时的单调时钟读数；控制面按它折算出控制面时间（ADR 0018）。
    monotonic_ms: i64,
    source: LogSource,
    level: LogLevel,
    text: String,
}

impl Pending {
    /// 编码成 `LogLine` 之后大约的字节数（文字、两段上下文加固定的开销）。
    fn size(&self) -> usize {
        self.text.len() + self.before.len() + self.after.len() + LOG_LINE_OVERHEAD
    }
}

#[cfg(test)]
#[path = "local_protocol_tests.rs"]
mod local_protocol_tests;

/// 超长行的拆分（[`LineSplitter`]）：拆开的位置、每一段带的上下文。
mod splitter_tests;

/// 一批日志、一批动作明细按字节数发出（[`MAX_BATCH_BYTES`]）：每个事件、每行都在各自的上限以内时，连接正常、队列是空的情况下
/// 没有一批因为大小被 [`Telemetry::send`] 整批丢掉。
mod batch_tests;

/// 进度和动作摘要的「只留最新一份、每秒最多一次」（[`Latest`]）。集成测试（tests/logs.rs、tests/action_summary.rs）
/// 量得到间隔和「最后一份先于结果」，量不准「第一份是哪一份」：转发只在 [`TICK`] 上发生，节点写得和它一样快时，第一次
/// 转发之前节点可能已经写了第二份（机器忙时更常见，#706）。第一份不等间隔这一条在这里按状态断言。
mod latest_tests;

/// 事件管道里的一行太长：日志（SDK 日志的消息、不认识的内容）超过 [`MAX_LINE_BYTES`] 拆开，一行超过
/// [`MAX_EVENT_LINE_BYTES`] 丢弃并写一行警告（#674）。
mod long_event_tests;

/// 遥测缓冲按任务累积的表有界、任务结束后清理（#1375），指标占位条目有界。
mod telemetry_tables_tests;
