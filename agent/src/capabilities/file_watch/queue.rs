//! 还没发给调用方的事件，和把它们发出去的任务（[`pump`]）。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{Notify, mpsc};
use tonic::Status;

use crate::capabilities::fs::BATCH;
use crate::proto::{
    FileEvent, FileEventKind, FileInfo, WatchFilesResponse, WatchHeartbeat, WatchSnapshot,
    watch_files_response,
};

// ---- 队列 ----

/// 队列的一项。
pub(super) enum Entry {
    /// 一份快照（取代队列里还没发出的一切）。
    Snapshot {
        files: Vec<FileInfo>,
        missed: bool,
    },
    Event(FileEvent),
    /// 监听结束（出错）。
    End(Status),
}

/// 读 inotify 的线程和发给调用方的任务之间的队列。
pub(super) struct Queue {
    /// (序号, 项)：序号连续递增。
    entries: VecDeque<(u64, Entry)>,
    next_seq: u64,
    /// 队列里的事件数和上限。
    events: usize,
    capacity: usize,
    /// 路径 → 这个路径在队列里的最后一个事件是修改时它的序号：再次修改时合并进它。
    tail_modified: HashMap<String, u64>,
    /// 监听已经结束，不再接受新的项。
    ended: bool,
}

impl Queue {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            next_seq: 0,
            events: 0,
            capacity,
            tail_modified: HashMap::new(),
            ended: false,
        }
    }

    fn append(&mut self, entry: Entry) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.entries.push_back((seq, entry));
        seq
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.events = 0;
        self.tail_modified.clear();
    }

    /// 放进一个事件；队列已满时清空队列并返回 false（要重新给快照）。
    fn event(&mut self, event: FileEvent) -> bool {
        let path = event
            .file
            .as_ref()
            .map(|f| f.path.clone())
            .unwrap_or_default();
        let modified = event.kind == FileEventKind::Modified as i32;
        if modified && let Some(seq) = self.tail_modified.get(&path).copied() {
            let front = self.entries.front().map_or(seq, |(s, _)| *s);
            if let Some((s, Entry::Event(queued))) = self.entries.get_mut((seq - front) as usize)
                && *s == seq
            {
                queued.file = event.file;
                return true;
            }
        }
        if self.events >= self.capacity {
            self.clear();
            return false;
        }
        self.tail_modified.remove(&path);
        if !event.old_path.is_empty() {
            self.tail_modified.remove(&event.old_path);
        }
        let seq = self.append(Entry::Event(event));
        self.events += 1;
        if modified {
            self.tail_modified.insert(path, seq);
        }
        true
    }

    fn pop(&mut self) -> Option<Entry> {
        let (seq, entry) = self.entries.pop_front()?;
        if let Entry::Event(event) = &entry {
            self.events -= 1;
            if let Some(file) = &event.file
                && self.tail_modified.get(&file.path) == Some(&seq)
            {
                self.tail_modified.remove(&file.path);
            }
        }
        Some(entry)
    }
}

/// 两边共享的状态。
pub(super) struct Shared {
    pub(super) queue: Mutex<Queue>,
    pub(super) notify: Notify,
    /// 调用方已经放弃（或监听已经结束）：读 inotify 的线程随之退出。
    pub(super) stopped: AtomicBool,
}

impl Shared {
    /// 放进一份快照（取代队列里还没发出的一切）或监听的结束（排在还没发出的事件之后）。
    pub(super) fn push(&self, entry: Entry) {
        let mut queue = self.queue.lock().unwrap();
        if queue.ended {
            return;
        }
        match entry {
            Entry::End(_) => queue.ended = true,
            _ => queue.clear(),
        }
        queue.append(entry);
        drop(queue);
        self.notify.notify_one();
    }

    /// 放进一个事件；队列已满时返回 false。
    pub(super) fn event(&self, event: FileEvent) -> bool {
        let accepted = self.queue.lock().unwrap().event(event);
        self.notify.notify_one();
        accepted
    }

    pub(super) fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }
}

/// 把队列发给调用方，没有别的回复时发心跳；调用方放弃时让读 inotify 的线程退出。
pub(super) async fn pump(
    shared: Arc<Shared>,
    tx: mpsc::Sender<Result<WatchFilesResponse, Status>>,
    heartbeat: Duration,
) {
    let message = |message| -> Result<WatchFilesResponse, Status> {
        Ok(WatchFilesResponse {
            message: Some(message),
        })
    };
    'pump: loop {
        let entry = loop {
            if let Some(entry) = shared.queue.lock().unwrap().pop() {
                break entry;
            }
            tokio::select! {
                () = shared.notify.notified() => {}
                () = tokio::time::sleep(heartbeat) => {
                    let beat = message(watch_files_response::Message::Heartbeat(WatchHeartbeat {}));
                    if tx.send(beat).await.is_err() {
                        break 'pump;
                    }
                }
                () = tx.closed() => break 'pump,
            }
        };
        match entry {
            Entry::Snapshot { files, missed } => {
                let mut batches: Vec<Vec<FileInfo>> = Vec::new();
                let mut files = files.into_iter().peekable();
                // 空快照也发一批。
                loop {
                    batches.push(files.by_ref().take(BATCH).collect());
                    if files.peek().is_none() {
                        break;
                    }
                }
                let count = batches.len();
                for (i, files) in batches.into_iter().enumerate() {
                    let batch = WatchSnapshot {
                        files,
                        first: i == 0,
                        last: i + 1 == count,
                        missed,
                    };
                    if tx
                        .send(message(watch_files_response::Message::Snapshot(batch)))
                        .await
                        .is_err()
                    {
                        break 'pump;
                    }
                }
            }
            Entry::Event(event) => {
                if tx
                    .send(message(watch_files_response::Message::Event(event)))
                    .await
                    .is_err()
                {
                    break 'pump;
                }
            }
            Entry::End(status) => {
                let _ = tx.send(Err(status)).await;
                break 'pump;
            }
        }
    }
    shared.stopped.store(true, Ordering::Relaxed);
}
