//! 读 inotify 的线程：维护调用方已经知道的文件，把变化翻译成事件。

use std::collections::HashMap;
use std::ops::ControlFlow;
use std::os::fd::AsFd as _;
use std::path::Path;
use std::time::Duration;

use nix::errno::Errno;
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::inotify::{AddWatchFlags, InitFlags, Inotify, InotifyEvent, WatchDescriptor};
use tonic::Status;

use super::queue::{Entry, Shared};
use super::{MOVE_PAIRING, STOP_CHECK, dir_mask};
use crate::capabilities::fs::{
    Pattern, Visit, file_info, io_status, join, matching, same_file, sorted_entries, walk,
};
use crate::proto::{FileEvent, FileEventKind, FileInfo};

// ---- 读 inotify ----

/// 一次监听：inotify 实例、各目录的 watch，和调用方已经知道的文件。
pub(super) struct Watcher {
    inotify: Inotify,
    /// 被监听的目录（请求里的写法）。
    root: String,
    root_wd: WatchDescriptor,
    pattern: Pattern,
    recursive: bool,
    /// watch → 目录的路径。
    dirs: HashMap<WatchDescriptor, String>,
    /// 调用方已经知道的匹配的文件（快照加上之后的事件）：路径 → 最后一次看到的属性。
    index: HashMap<String, FileInfo>,
}

/// 处理一批 inotify 事件之后怎么办。
enum Flow {
    Continue,
    /// 事件队列溢出：重新给快照。
    Resnapshot,
    /// 监听结束。
    End(Status),
}

/// 一个还没配对的 `IN_MOVED_FROM`。
struct MovedFrom {
    cookie: u32,
    path: String,
    is_dir: bool,
}

impl Watcher {
    /// 建 inotify 实例、加上目录的 watch；目录的错误作为调用的错误。
    pub(super) fn start(root: String, pattern: Pattern, recursive: bool) -> Result<Self, Status> {
        let inotify = Inotify::init(InitFlags::IN_NONBLOCK | InitFlags::IN_CLOEXEC).map_err(
            |errno| match errno {
                Errno::EMFILE | Errno::ENFILE => Status::resource_exhausted(format!(
                    "监听 {root} 失败：inotify 实例数超过了系统上限（{}）：调大这个上限，或减少同时进行的监听",
                    limit("max_user_instances")
                )),
                errno => Status::internal(format!("监听 {root} 失败：{errno}")),
            },
        )?;
        let root_wd = inotify
            .add_watch(Path::new(&root), dir_mask())
            .map_err(|errno| watch_error(errno, &root))?;
        // add_watch 只要求能读目录本身，列出它还要能进入。
        std::fs::read_dir(&root).map_err(|error| io_status(&error, &root))?;
        Ok(Self {
            inotify,
            root_wd,
            dirs: HashMap::from([(root_wd, root.clone())]),
            root,
            pattern,
            recursive,
            index: HashMap::new(),
        })
    }

    /// 先给快照，再一直读 inotify，直到调用方放弃（返回值没有人收）或出错。
    pub(super) fn run(&mut self, shared: &Shared) -> Status {
        let mut missed = false;
        'snapshot: loop {
            match self.scan() {
                Ok(files) => shared.push(Entry::Snapshot { files, missed }),
                Err(status) => return status,
            }
            missed = true;
            let mut moved: Option<MovedFrom> = None;
            loop {
                if shared.stopped() {
                    return Status::cancelled("调用方已放弃监听");
                }
                let wait = if moved.is_some() {
                    MOVE_PAIRING
                } else {
                    STOP_CHECK
                };
                let events = match self.read(wait) {
                    Ok(events) => events,
                    Err(errno) => {
                        return Status::internal(format!(
                            "读 {} 的 inotify 事件失败：{errno}",
                            self.root
                        ));
                    }
                };
                if events.is_empty() {
                    // 等不到配对的 IN_MOVED_TO：移出了监听范围。
                    if let Some(from) = moved.take() {
                        match self.moved_out(shared, from) {
                            Flow::Continue => {}
                            Flow::Resnapshot => continue 'snapshot,
                            Flow::End(status) => return status,
                        }
                    }
                    continue;
                }
                for event in events {
                    match self.handle(shared, event, &mut moved) {
                        Flow::Continue => {}
                        Flow::Resnapshot => continue 'snapshot,
                        Flow::End(status) => return status,
                    }
                }
            }
        }
    }

    /// 等到有事件（最多 `wait`），读出现有的全部事件。
    fn read(&self, wait: Duration) -> Result<Vec<InotifyEvent>, Errno> {
        let timeout = PollTimeout::try_from(wait).unwrap_or(PollTimeout::MAX);
        let mut fds = [PollFd::new(self.inotify.as_fd(), PollFlags::POLLIN)];
        match poll(&mut fds, timeout) {
            Ok(0) | Err(Errno::EINTR) => return Ok(Vec::new()),
            Ok(_) => {}
            Err(errno) => return Err(errno),
        }
        let mut all = Vec::new();
        loop {
            match self.inotify.read_events() {
                Ok(events) if events.is_empty() => break,
                Ok(events) => all.extend(events),
                Err(Errno::EAGAIN) => break,
                Err(Errno::EINTR) => continue,
                Err(errno) => return Err(errno),
            }
        }
        Ok(all)
    }

    /// 列出当前匹配的文件（递归时顺便给每个子目录加上 watch），作为新的「调用方已经知道的文件」。
    /// 顺序与 `files.list` 相同。
    fn scan(&mut self) -> Result<Vec<FileInfo>, Status> {
        let top =
            sorted_entries(Path::new(&self.root)).map_err(|error| io_status(&error, &self.root))?;
        let (found, dirs) = self.list(self.root_wd, &self.root, top)?;
        // 不再存在的目录的 watch 去掉（移出去的目录还在别处，不去掉会继续收到它的事件）。
        for (wd, _) in self.dirs.iter().filter(|(wd, _)| !dirs.contains_key(wd)) {
            let _ = self.inotify.rm_watch(*wd);
        }
        self.dirs = dirs;
        self.index = found.iter().map(|f| (f.path.clone(), f.clone())).collect();
        Ok(found)
    }

    /// 列出目录 `dir`（它的 watch 是 `wd`，条目是 `entries`）：匹配的文件，和它连同子目录（递归时，先加 watch 再列出）的 watch。
    fn list(
        &self,
        wd: WatchDescriptor,
        dir: &str,
        entries: Vec<(String, std::fs::DirEntry)>,
    ) -> Result<(Vec<FileInfo>, HashMap<WatchDescriptor, String>), Status> {
        let mut scan = Scan {
            inotify: &self.inotify,
            found: Vec::new(),
            dirs: HashMap::from([(wd, dir.to_string())]),
        };
        match walk(dir, entries, &self.pattern, self.recursive, &mut scan) {
            ControlFlow::Continue(()) => Ok((scan.found, scan.dirs)),
            ControlFlow::Break(status) => Err(status),
        }
    }

    fn matching(&self, name: &str, path: &str) -> Option<FileInfo> {
        matching(&self.pattern, name, path)
    }

    /// 发出一个事件，记下调用方由此知道的文件。
    fn emit(
        &mut self,
        shared: &Shared,
        kind: FileEventKind,
        file: FileInfo,
        old_path: &str,
    ) -> Flow {
        if !old_path.is_empty() {
            self.index.remove(old_path);
        }
        if kind == FileEventKind::Deleted {
            self.index.remove(&file.path);
        } else {
            self.index.insert(file.path.clone(), file.clone());
        }
        let event = FileEvent {
            kind: kind as i32,
            file: Some(file),
            old_path: old_path.to_string(),
        };
        if shared.event(event) {
            Flow::Continue
        } else {
            Flow::Resnapshot
        }
    }

    /// 一个文件出现在 `path`（新建或移进来）：调用方已经知道同一个文件时不重复报告。
    fn appeared(&mut self, shared: &Shared, name: &str, path: &str) -> Flow {
        let Some(info) = self.matching(name, path) else {
            return Flow::Continue;
        };
        match self.index.get(path) {
            Some(known) if same_file(known, &info) => Flow::Continue,
            Some(known) => {
                // 原来在这个路径上的文件被替换掉了。
                let known = known.clone();
                and_then(self.emit(shared, FileEventKind::Deleted, known, ""), || {
                    self.emit(shared, FileEventKind::Created, info, "")
                })
            }
            None => self.emit(shared, FileEventKind::Created, info, ""),
        }
    }

    /// `path` 上调用方已经知道的文件不在了（删除或移出去）。
    fn gone(&mut self, shared: &Shared, path: &str) -> Flow {
        match self.index.get(path).cloned() {
            Some(known) => self.emit(shared, FileEventKind::Deleted, known, ""),
            None => Flow::Continue,
        }
    }

    /// 一个目录下（含更深的子目录）调用方已经知道的文件，按路径排序。
    fn known_under(&self, dir: &str) -> Vec<String> {
        let prefix = format!("{dir}/");
        let mut paths: Vec<String> = self
            .index
            .keys()
            .filter(|p| p.starts_with(&prefix))
            .cloned()
            .collect();
        paths.sort();
        paths
    }

    /// 递归时新出现一个子目录（新建或移进来）：加上 watch，里面已有的文件作为新建报告。
    fn dir_appeared(&mut self, shared: &Shared, dir: &str) -> Flow {
        let wd = match self.inotify.add_watch(Path::new(dir), dir_mask()) {
            Ok(wd) => wd,
            Err(Errno::ENOSPC) => return Flow::End(watch_error(Errno::ENOSPC, dir)),
            Err(_) => return Flow::Continue,
        };
        let Ok(entries) = sorted_entries(Path::new(dir)) else {
            return Flow::Continue;
        };
        let (found, dirs) = match self.list(wd, dir, entries) {
            Ok(listed) => listed,
            Err(status) => return Flow::End(status),
        };
        self.dirs.extend(dirs);
        for info in found {
            let name = info.path.rsplit('/').next().unwrap_or_default().to_string();
            let path = info.path.clone();
            match self.appeared(shared, &name, &path) {
                Flow::Continue => {}
                other => return other,
            }
        }
        Flow::Continue
    }

    /// 递归时一个子目录不在了（删除或移出去）：去掉它和下面的 watch，里面调用方已经知道的文件作为删除报告。
    fn dir_gone(&mut self, shared: &Shared, dir: &str) -> Flow {
        let prefix = format!("{dir}/");
        let stale: Vec<WatchDescriptor> = self
            .dirs
            .iter()
            .filter(|(_, path)| *path == dir || path.starts_with(&prefix))
            .map(|(wd, _)| *wd)
            .collect();
        for wd in stale {
            self.dirs.remove(&wd);
            let _ = self.inotify.rm_watch(wd);
        }
        for path in self.known_under(dir) {
            match self.gone(shared, &path) {
                Flow::Continue => {}
                other => return other,
            }
        }
        Flow::Continue
    }

    /// 递归时一个子目录在监听范围内改名：下面的 watch 换成新路径，里面调用方已经知道的文件作为改名报告。
    fn dir_moved(&mut self, shared: &Shared, from: &str, to: &str) -> Flow {
        let prefix = format!("{from}/");
        for path in self.dirs.values_mut() {
            if path == from {
                *path = to.to_string();
            } else if let Some(rest) = path.strip_prefix(&prefix) {
                *path = format!("{to}/{rest}");
            }
        }
        for old in self.known_under(from) {
            let new = format!("{to}/{}", &old[prefix.len()..]);
            let Some(mut info) = self.index.get(&old).cloned() else {
                continue;
            };
            if let Ok(metadata) = std::fs::metadata(&new) {
                info = file_info(new.clone(), &metadata);
            } else {
                info.path = new.clone();
            }
            match self.emit(shared, FileEventKind::Moved, info, &old) {
                Flow::Continue => {}
                other => return other,
            }
        }
        Flow::Continue
    }

    /// 等不到配对的 `IN_MOVED_FROM`：移出了监听范围。
    fn moved_out(&mut self, shared: &Shared, from: MovedFrom) -> Flow {
        if from.is_dir {
            self.dir_gone(shared, &from.path)
        } else {
            self.gone(shared, &from.path)
        }
    }

    /// 处理一个 inotify 事件。
    fn handle(
        &mut self,
        shared: &Shared,
        event: InotifyEvent,
        moved: &mut Option<MovedFrom>,
    ) -> Flow {
        let mask = event.mask;
        if mask.contains(AddWatchFlags::IN_Q_OVERFLOW) {
            moved.take();
            return Flow::Resnapshot;
        }
        // 前面的 IN_MOVED_FROM 后面紧跟的不是配对的 IN_MOVED_TO：移出了监听范围。
        if let Some(from) = moved.take_if(|from| {
            !(mask.contains(AddWatchFlags::IN_MOVED_TO) && event.cookie == from.cookie)
        }) {
            match self.moved_out(shared, from) {
                Flow::Continue => {}
                other => return other,
            }
        }
        if event.wd == self.root_wd
            && mask.intersects(
                AddWatchFlags::IN_DELETE_SELF
                    | AddWatchFlags::IN_MOVE_SELF
                    | AddWatchFlags::IN_IGNORED,
            )
        {
            return Flow::End(Status::not_found(format!(
                "被监听的目录 {} 已被删除或改名，监听结束",
                self.root
            )));
        }
        if mask.contains(AddWatchFlags::IN_UNMOUNT) {
            return Flow::End(Status::failed_precondition(format!(
                "被监听的目录 {} 所在的文件系统已被卸载，监听结束",
                self.root
            )));
        }
        if mask.contains(AddWatchFlags::IN_IGNORED) {
            self.dirs.remove(&event.wd);
            return Flow::Continue;
        }
        let (Some(dir), Some(name)) = (self.dirs.get(&event.wd), event.name.as_ref()) else {
            return Flow::Continue;
        };
        // 名字不是 UTF-8 的跳过（与 files.list 相同）。
        let Some(name) = name.to_str().map(str::to_string) else {
            return Flow::Continue;
        };
        let path = join(dir, &name);
        let is_dir = mask.contains(AddWatchFlags::IN_ISDIR);
        if is_dir && !self.recursive {
            return Flow::Continue;
        }
        if mask.contains(AddWatchFlags::IN_MOVED_FROM) {
            *moved = Some(MovedFrom {
                cookie: event.cookie,
                path,
                is_dir,
            });
            return Flow::Continue;
        }
        if mask.contains(AddWatchFlags::IN_MOVED_TO) {
            return match moved.take() {
                Some(from) if from.is_dir => self.dir_moved(shared, &from.path, &path),
                Some(from) => self.file_moved(shared, &from.path, &name, &path),
                None if is_dir => self.dir_appeared(shared, &path),
                None => self.appeared(shared, &name, &path),
            };
        }
        if is_dir {
            if mask.contains(AddWatchFlags::IN_CREATE) {
                return self.dir_appeared(shared, &path);
            }
            if mask.contains(AddWatchFlags::IN_DELETE) {
                return self.dir_gone(shared, &path);
            }
            return Flow::Continue;
        }
        if mask.contains(AddWatchFlags::IN_CREATE) {
            return self.appeared(shared, &name, &path);
        }
        if mask.contains(AddWatchFlags::IN_DELETE) {
            return self.gone(shared, &path);
        }
        let kind = if mask.contains(AddWatchFlags::IN_CLOSE_WRITE) {
            FileEventKind::Closed
        } else if mask.contains(AddWatchFlags::IN_MODIFY) {
            FileEventKind::Modified
        } else {
            return Flow::Continue;
        };
        match self.matching(&name, &path) {
            Some(info) => self.emit(shared, kind, info, ""),
            None => Flow::Continue,
        }
    }

    /// 一个文件在监听范围内改名：改名后不再匹配是删除，之前调用方不知道它是新建。
    fn file_moved(&mut self, shared: &Shared, from: &str, name: &str, to: &str) -> Flow {
        let known = self.index.contains_key(from);
        let info = self.matching(name, to);
        match (known, info) {
            (true, Some(info)) => {
                // 改名覆盖了调用方知道的另一个文件。
                let replaced = self
                    .index
                    .get(to)
                    .filter(|other| !same_file(other, &info))
                    .cloned();
                let flow = match replaced {
                    Some(other) => self.emit(shared, FileEventKind::Deleted, other, ""),
                    None => Flow::Continue,
                };
                and_then(flow, || self.emit(shared, FileEventKind::Moved, info, from))
            }
            (true, None) => self.gone(shared, from),
            (false, Some(_)) => self.appeared(shared, name, to),
            (false, None) => Flow::Continue,
        }
    }
}

/// 前一步继续时才做下一步。
fn and_then(flow: Flow, next: impl FnOnce() -> Flow) -> Flow {
    match flow {
        Flow::Continue => next(),
        other => other,
    }
}

/// 加 watch 失败转成 gRPC 状态。
fn watch_error(errno: Errno, path: &str) -> Status {
    match errno {
        Errno::ENOSPC => Status::resource_exhausted(format!(
            "监听 {path} 失败：监听的目录数超过了系统上限（{}）：调大这个上限，或缩小监听范围（不递归，或监听更深的目录）",
            limit("max_user_watches")
        )),
        errno => io_status(&std::io::Error::from(errno), path),
    }
}

/// inotify 的一项系统上限，例如 `/proc/sys/fs/inotify/max_user_watches = 8192`。
fn limit(name: &str) -> String {
    let file = format!("/proc/sys/fs/inotify/{name}");
    match std::fs::read_to_string(&file) {
        Ok(value) => format!("{file} = {}", value.trim()),
        Err(_) => file,
    }
}

/// 列出时顺便给每个子目录加上 watch（[`Watcher::list`]）。
struct Scan<'w> {
    inotify: &'w Inotify,
    found: Vec<FileInfo>,
    dirs: HashMap<WatchDescriptor, String>,
}

impl Visit for Scan<'_> {
    type Stop = Status;

    fn file(&mut self, file: FileInfo) -> ControlFlow<Status> {
        self.found.push(file);
        ControlFlow::Continue(())
    }

    /// 先加 watch 再列出：列出之后的变化不会漏掉。加不上的跳过，超过系统上限时监听结束。
    fn enter(&mut self, dir: &str) -> ControlFlow<Status, bool> {
        match self.inotify.add_watch(Path::new(dir), dir_mask()) {
            Ok(wd) => {
                self.dirs.insert(wd, dir.to_string());
                ControlFlow::Continue(true)
            }
            Err(Errno::ENOSPC) => ControlFlow::Break(watch_error(Errno::ENOSPC, dir)),
            Err(_) => ControlFlow::Continue(false),
        }
    }
}
