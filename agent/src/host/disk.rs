//! 磁盘：在单独的线程里逐个挂载点 statvfs（#287）。
//!
//! statvfs 可能卡住（网络文件系统、掉线的设备），所以不放采样线程里等，更不能碰异步运行时。采样线程等它最多
//! [`super::DISK_TIMEOUT`]，等不到就把这一轮照常发出去、把原因写进 `problems`；连续几轮没有回应就丢下这个
//! 线程、换一个——卡住的那个醒来时接收端已经没了，自己退出。
//!
//! 读失败的挂载点在 [`FAILING_COOLDOWN`] 之内不再尝试，免得每一轮都等满超时；它每轮留一行 problem，
//! 界面上看得到「还在失败」。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use nix::sys::statvfs::{Statvfs, statvfs};

use crate::proto::HostDisk;

use super::parse::{self, Mount};

/// 读失败的挂载点冷却这么久不再尝试。
const FAILING_COOLDOWN: Duration = Duration::from_secs(60);

/// 一次磁盘采样的结果。
pub(super) struct Sample {
    pub disks: Vec<HostDisk>,
    pub problems: Vec<String>,
}

/// SFLY_HOME 的两个目录：判 `agent_home` 用。
#[derive(Clone)]
struct Home {
    work_dir: PathBuf,
    venv: PathBuf,
}

/// 采集磁盘的线程：请求是挂载点列表，回应是一次采样。
pub(super) struct Disks {
    requests: Sender<Vec<Mount>>,
    replies: Receiver<Sample>,
    home: Home,
    missed: u32,
}

impl Disks {
    pub fn spawn(work_dir: PathBuf, venv: PathBuf) -> Disks {
        let home = Home { work_dir, venv };
        let (requests, replies) = channels(&home);
        Disks {
            requests,
            replies,
            home,
            missed: 0,
        }
    }

    /// 采一轮：读 `/proc/mounts`，交给线程 statvfs，最多等 [`super::DISK_TIMEOUT`]。
    pub fn sample(&mut self, problems: &mut Vec<String>) -> Vec<HostDisk> {
        let mounts = match std::fs::read_to_string("/proc/mounts") {
            Ok(text) => parse::parse_mounts(&text),
            Err(error) => {
                problems.push(format!("磁盘: 读不到 /proc/mounts（{error}）"));
                return Vec::new();
            }
        };
        if self.requests.send(mounts).is_err() {
            problems.push("磁盘: 读取线程已退出".to_string());
            self.restart();
            return Vec::new();
        }
        match self.replies.recv_timeout(super::DISK_TIMEOUT) {
            Ok(sample) => {
                self.missed = 0;
                problems.extend(sample.problems);
                sample.disks
            }
            Err(RecvTimeoutError::Timeout) => {
                self.missed += 1;
                problems.push("磁盘: 读取超时".to_string());
                if self.missed >= super::DISK_RESTART_AFTER {
                    self.restart();
                }
                Vec::new()
            }
            Err(RecvTimeoutError::Disconnected) => {
                problems.push("磁盘: 读取线程已退出".to_string());
                self.restart();
                Vec::new()
            }
        }
    }

    /// 换一个新的读取线程（旧的那个卡着，不 join）。
    fn restart(&mut self) {
        let (requests, replies) = channels(&self.home);
        self.requests = requests;
        self.replies = replies;
        self.missed = 0;
    }
}

fn channels(home: &Home) -> (Sender<Vec<Mount>>, Receiver<Sample>) {
    let (requests, inbox) = mpsc::channel();
    let (outbox, replies) = mpsc::channel();
    let home = home.clone();
    std::thread::Builder::new()
        .name("sfly-disks".into())
        .spawn(move || worker(inbox, outbox, &home))
        .expect("spawn the disk statvfs thread");
    (requests, replies)
}

fn worker(inbox: Receiver<Vec<Mount>>, outbox: Sender<Sample>, home: &Home) {
    let mut failing: HashMap<String, Instant> = HashMap::new();
    while let Ok(mounts) = inbox.recv() {
        if outbox.send(sample(&mounts, &mut failing, home)).is_err() {
            return;
        }
    }
}

fn sample(mounts: &[Mount], failing: &mut HashMap<String, Instant>, home: &Home) -> Sample {
    let now = Instant::now();
    let mut sample = Sample {
        disks: Vec::new(),
        problems: Vec::new(),
    };
    for mount in mounts {
        if let Some(since) = failing.get(&mount.mount_point) {
            if now.duration_since(*since) < FAILING_COOLDOWN {
                sample.problems.push(format!(
                    "磁盘 {}: 读取失败，{} 秒内不再尝试",
                    mount.mount_point,
                    FAILING_COOLDOWN.as_secs()
                ));
                continue;
            }
        }
        let point = Path::new(&mount.mount_point);
        // 绑定挂载的单个文件（容器里的 /etc/hosts 之类）不是一块盘，不占界面。
        if !point.is_dir() {
            continue;
        }
        match statvfs(point) {
            Ok(stats) => {
                failing.remove(&mount.mount_point);
                sample.disks.push(disk(mount, &stats));
            }
            Err(error) => {
                failing.insert(mount.mount_point.clone(), now);
                sample
                    .problems
                    .push(format!("磁盘 {}: {error}", mount.mount_point));
            }
        }
    }
    mark_agent_home(&mut sample.disks, home);
    sample
}

fn disk(mount: &Mount, stats: &Statvfs) -> HostDisk {
    let block = u64::try_from(stats.fragment_size()).unwrap_or(0);
    let blocks = u64::try_from(stats.blocks()).unwrap_or(0);
    let free = u64::try_from(stats.blocks_free()).unwrap_or(0);
    let available = u64::try_from(stats.blocks_available()).unwrap_or(0);
    let files = u64::try_from(stats.files()).unwrap_or(0);
    let files_free = u64::try_from(stats.files_free()).unwrap_or(0);
    let total = blocks.saturating_mul(block);
    // 「已用」用 f_bfree、「可用」用 f_bavail：ext4 等给 root 留了保留块，两项相加不一定等于总量
    // （与 monitor_system 的 disk_used_percent 同口径）。
    let used = blocks.saturating_sub(free).saturating_mul(block);
    HostDisk {
        mount_point: mount.mount_point.clone(),
        device: mount.device.clone(),
        fs_type: mount.fs_type.clone(),
        total_bytes: total,
        available_bytes: available.saturating_mul(block),
        used_bytes: used,
        used_percent: parse::percent(used, total),
        inode_used_percent: (files > 0)
            .then(|| parse::percent(files.saturating_sub(files_free), files)),
        agent_home: false,
    }
}

/// 标出 SFLY_HOME 所在的文件系统：工作目录与共享 venv 各找一个最长前缀匹配的挂载点。
fn mark_agent_home(disks: &mut [HostDisk], home: &Home) {
    for path in [&home.work_dir, &home.venv] {
        let best = disks
            .iter_mut()
            .filter(|disk| path.starts_with(Path::new(&disk.mount_point)))
            .max_by_key(|disk| disk.mount_point.len());
        if let Some(disk) = best {
            disk.agent_home = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk_at(mount_point: &str) -> HostDisk {
        HostDisk {
            mount_point: mount_point.into(),
            ..Default::default()
        }
    }

    #[test]
    fn the_longest_matching_mount_point_is_the_agent_home() {
        let mut disks = vec![disk_at("/"), disk_at("/home")];
        let home = Home {
            work_dir: "/home/sfly/work".into(),
            venv: "/home/sfly/venv".into(),
        };
        mark_agent_home(&mut disks, &home);
        assert!(!disks[0].agent_home, "根目录也匹配，但不是最长的那一个");
        assert!(disks[1].agent_home);
    }

    #[test]
    fn without_a_matching_mount_point_nothing_is_marked() {
        let mut disks = vec![disk_at("/data")];
        let home = Home {
            work_dir: "/home/sfly/work".into(),
            venv: "/home/sfly/venv".into(),
        };
        mark_agent_home(&mut disks, &home);
        assert!(!disks[0].agent_home);
    }
}
