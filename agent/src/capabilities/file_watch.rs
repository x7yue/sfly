//! Agent 能力 `files.watch`：监听一个目录（`files.watch`）。协议见 `proto/sfly/agent/v1/file_watch.proto`。
//!
//! 被监听的一方（[`FileWatch`]，一个监听一个 inotify 实例）：
//!
//! - 先加上目录的 watch，再列出当前的文件作为快照，所以快照之后的变化不会漏掉（可能和快照重复）。
//!   递归时每个子目录一个 watch，监听期间新建（或移进来）的子目录随即加上 watch 并扫描，里面已有的文件作为新建报告。
//! - 一个线程读 inotify、维护「调用方已经知道的文件」（快照加上之后的事件，[`Watcher::index`]），翻译成事件放进队列；
//!   另一个任务（[`pump`]）把队列发给调用方，调用方读得慢时队列变长。队列（[`Queue`]）里还没有发出的连续几次修改
//!   合并成一个事件；超过上限（[`DEFAULT_QUEUE_EVENTS`]，[`crate::Config::watch_queue_events`]）或内核的 inotify 队列溢出
//!   （`IN_Q_OVERFLOW`）时丢掉还没发出的事件，
//!   重新扫描，给一份标明「可能有遗漏」的快照。
//! - 没有别的回复时定期发心跳，调用方据此发现连接已经中断。
//!
//! 调用的一方（[`watch`]，节点所在的 Agent）把回复转给 SDK；连另一台 Agent 时，连接中断（出错、对方超过 `timeout`
//! 没有任何回复）后自动重连，重连后的快照标明「可能有遗漏」。重连 `timeout` 秒内没有成功时以「连不通」失败。
//!
//! 只报告发生了什么，不判断文件是否写完。inotify 只在 Linux 的本地文件系统上可靠（网络文件系统上看不到别的机器的修改）。

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::ops::ControlFlow;
use std::os::fd::AsFd as _;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nix::errno::Errno;
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::inotify::{AddWatchFlags, InitFlags, Inotify, InotifyEvent, WatchDescriptor};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;
use tokio_stream::StreamExt as _;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status};

use super::fs::{
    BATCH, Pattern, Visit, absolute, file_info, file_json, io_status, join, matching, same_file,
    sorted_entries, walk,
};
use super::{Capability, Host, Module};
use crate::calls::{
    Backoff, BoxFuture, BoxStream, Call, CallError, Method, Target, format_seconds, no_reply,
    on_target,
};
use crate::proto::agent_file_watch_client::AgentFileWatchClient;
use crate::proto::agent_file_watch_server::{AgentFileWatch, AgentFileWatchServer};
use crate::proto::{
    FileEvent, FileEventKind, FileInfo, WatchFilesRequest, WatchFilesResponse, WatchHeartbeat,
    WatchSnapshot, watch_files_response,
};

mod caller;
mod queue;
mod watcher;

pub const MODULE: Module = Module {
    capability: Capability {
        name: "files.watch",
        version: 1,
    },
    methods: &[Method {
        name: "files.watch",
        call: watch_call,
    }],
    add_service,
};

fn add_service(routes: &mut tonic::service::RoutesBuilder, host: &Host) {
    routes.add_service(AgentFileWatchServer::new(FileWatch::new(host)));
}

/// 队列里最多有多少个还没发出的事件，超过时重新给快照。
pub const DEFAULT_QUEUE_EVENTS: usize = 10_000;

/// 请求里没有指定时的心跳间隔。
const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(10);

/// 心跳间隔的下限。
const MIN_HEARTBEAT: Duration = Duration::from_millis(100);

/// 读 inotify 的线程每隔多久看一眼调用方是否已经放弃。
const STOP_CHECK: Duration = Duration::from_millis(200);

/// 改名事件（`IN_MOVED_FROM`）读完一批后再等多久配对的 `IN_MOVED_TO`，等不到就当作移出了监听范围。
const MOVE_PAIRING: Duration = Duration::from_millis(10);

/// 目录 watch 的事件。
fn dir_mask() -> AddWatchFlags {
    AddWatchFlags::IN_CREATE
        | AddWatchFlags::IN_MOVED_FROM
        | AddWatchFlags::IN_MOVED_TO
        | AddWatchFlags::IN_CLOSE_WRITE
        | AddWatchFlags::IN_MODIFY
        | AddWatchFlags::IN_DELETE
        | AddWatchFlags::IN_DELETE_SELF
        | AddWatchFlags::IN_MOVE_SELF
        | AddWatchFlags::IN_ONLYDIR
}

type WatchStream = BoxStream<WatchFilesResponse>;

/// `AgentFileWatch` 服务：供其它 Agent 调用，也被自己所在的 Agent 直接调用（[`Target::Local`]）。
pub struct FileWatch {
    /// 队列里最多有多少个还没发出的事件（[`Host::watch_queue_events`]）。
    queue_events: usize,
}

impl FileWatch {
    pub fn new(host: &Host) -> Self {
        Self {
            queue_events: host.watch_queue_events.max(1),
        }
    }
}

#[tonic::async_trait]
impl AgentFileWatch for FileWatch {
    type WatchStream = WatchStream;

    async fn watch(
        &self,
        request: Request<WatchFilesRequest>,
    ) -> Result<Response<Self::WatchStream>, Status> {
        let WatchFilesRequest {
            directory,
            pattern,
            recursive,
            heartbeat_ms,
        } = request.into_inner();
        absolute(&directory)?;
        let heartbeat = match heartbeat_ms {
            0 => DEFAULT_HEARTBEAT,
            ms => Duration::from_millis(ms.into()).max(MIN_HEARTBEAT),
        };
        let pattern = Pattern::new(&pattern);
        // 目录本身的错误（不存在、不是目录、没有权限）作为调用的错误。
        let mut watcher =
            tokio::task::spawn_blocking(move || Watcher::start(directory, pattern, recursive))
                .await
                .map_err(|error| Status::internal(format!("开始监听失败：{error}")))??;
        let shared = Arc::new(Shared {
            queue: Mutex::new(Queue::new(self.queue_events)),
            notify: Notify::new(),
            stopped: AtomicBool::new(false),
        });
        {
            let shared = shared.clone();
            std::thread::spawn(move || {
                let end = watcher.run(&shared);
                shared.push(Entry::End(end));
            });
        }
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(pump(shared, tx, heartbeat));
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }
}
