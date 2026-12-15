//! 主机快照（#287）：定时采集 Agent 所在机器的 CPU、内存和磁盘（每个任务的占用见后续切片），作为
//! `AgentMessage.host_snapshot` 发给控制面。
//!
//! - 采集在单独的阻塞线程里做（读 `/proc`、statvfs 都不进异步运行时）：`serve` 只从这个模块的通道里取成品。
//! - 不放进 Heartbeat：心跳是租约协议的一部分，采集慢或卡住不能推迟续约。
//! - 只在连上时采：断线期间采了也没处发；连上之后先采一次，之后按 `Welcome.host_snapshot_interval_ms`
//!   的间隔按固定节奏采（0 用 [`DEFAULT_INTERVAL`]）。

mod disk;
mod parse;

use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use tokio::sync::mpsc::UnboundedSender;

use crate::clock;
use crate::proto::{HostCpu, HostDisk, HostInfo, HostMemory, HostProblem, HostSnapshot};

/// 默认上报间隔：10 秒。比 `sfly_std.resources.monitor_system` 的默认采样间隔长——那边跟着单个任务走，
/// 这边看的是整台机器。
pub const DEFAULT_INTERVAL: Duration = Duration::from_secs(10);

/// 控制面下发的间隔的上下限：太小的值会让采集变成忙循环，太大的值界面上就看不到东西了。
const MIN_INTERVAL: Duration = Duration::from_secs(1);
const MAX_INTERVAL: Duration = Duration::from_secs(3600);

/// 一轮里等磁盘的时间上限：等不到也照常发这一轮，原因写进 `problems`。
const DISK_TIMEOUT: Duration = Duration::from_millis(1500);

/// 连续这么多轮等不到磁盘线程的回应，就换一个新的（旧的那个卡着，不 join）。
const DISK_RESTART_AFTER: u32 = 3;

/// 主机快照的采集线程。一个 Agent 一个，在第一次连接之前就建好；每条连接开始时 [`Host::connected`]、
/// 结束时 [`Host::disconnected`]。
pub struct Host {
    commands: mpsc::Sender<Command>,
    snapshots: tokio::sync::mpsc::UnboundedReceiver<HostSnapshot>,
}

impl Host {
    /// 起采集线程。`work_dir` 与 `venv` 用来标出 SFLY_HOME 所在的文件系统（磁盘快满时界面标黄）。
    pub fn spawn(work_dir: PathBuf, venv: PathBuf) -> Host {
        let (commands, inbox) = mpsc::channel();
        let (outbox, snapshots) = tokio::sync::mpsc::unbounded_channel();
        std::thread::Builder::new()
            .name("sfly-host".into())
            .spawn(move || worker(inbox, outbox, work_dir, venv))
            .expect("spawn the host snapshot thread");
        Host {
            commands,
            snapshots,
        }
    }

    /// 连上了：按 `interval_ms` 开始上报（0 用默认值），先采一次。
    pub fn connected(&mut self, interval_ms: u32) {
        // 上一条连接没发出去的几份没有意义（控制面只要最新一份），别让它们占着下一轮的队列。
        while self.snapshots.try_recv().is_ok() {}
        let _ = self.commands.send(Command::Start(interval(interval_ms)));
    }

    /// 断开了：停止采集（重连之后由 [`Host::connected`] 再开始）。
    pub fn disconnected(&self) {
        let _ = self.commands.send(Command::Stop);
    }

    /// 下一份要发的快照；采集线程没了时返回 `None`（连接照常，只是不再有快照）。
    pub async fn next(&mut self) -> Option<HostSnapshot> {
        self.snapshots.recv().await
    }
}

fn interval(interval_ms: u32) -> Duration {
    match interval_ms {
        0 => DEFAULT_INTERVAL,
        ms => Duration::from_millis(ms.into()).clamp(MIN_INTERVAL, MAX_INTERVAL),
    }
}

enum Command {
    /// 按这个间隔上报，立即先采一次。
    Start(Duration),
    /// 停止采集。
    Stop,
}

fn worker(
    inbox: mpsc::Receiver<Command>,
    outbox: UnboundedSender<HostSnapshot>,
    work_dir: PathBuf,
    venv: PathBuf,
) {
    let mut sampler = Sampler::new();
    let mut disks = disk::Disks::spawn(work_dir, venv);
    let mut interval: Option<Duration> = None;
    loop {
        let Some(current) = interval else {
            // 没连上：一直等到连上（或者 Host 被丢掉，Agent 在退出）。
            match inbox.recv() {
                Ok(Command::Start(start)) => interval = Some(start),
                // 已经停了，忽略。
                Ok(Command::Stop) => {}
                Err(_) => return,
            }
            continue;
        };
        let started = Instant::now();
        if outbox.send(sampler.snapshot(&mut disks)).is_err() {
            // 接收端没了：Agent 在退出。
            return;
        }
        // 按固定节奏：采集比间隔慢时马上开始下一轮，不把延迟累积下去。
        let wait = current.saturating_sub(started.elapsed());
        match inbox.recv_timeout(wait) {
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
            Ok(Command::Start(start)) => interval = Some(start),
            Ok(Command::Stop) => interval = None,
        }
    }
}

/// 跨轮保留的状态：上一次的 CPU 时间片（算差值用）。
struct Sampler {
    previous_cpu: Option<parse::CpuTimes>,
}

impl Sampler {
    fn new() -> Sampler {
        Sampler { previous_cpu: None }
    }

    fn snapshot(&mut self, disks: &mut disk::Disks) -> HostSnapshot {
        let mut problems = Vec::new();
        let host = host_info(&mut problems);
        let cpu = self.cpu(&mut problems);
        let memory = memory_info(&mut problems);
        let disk_list = disks.sample(&mut problems);
        let now = clock::Reading::now();
        HostSnapshot {
            agent_time_unix_ms: now.agent_time_ms,
            monotonic_ms: now.monotonic_ms,
            host: Some(host),
            cpu,
            memory,
            disks: disk_list,
            // 每个任务的占用在后续切片里加。proto3 的 repeated 分不出「这次没采到」和「一个任务都没有」，
            // 没采到的时候整个字段不出现，控制面只在带了它的时候覆盖上一份。
            tasks: Vec::new(),
            problems: problems
                .into_iter()
                .map(|text| HostProblem { text })
                .collect(),
        }
    }

    fn cpu(&mut self, problems: &mut Vec<String>) -> Option<HostCpu> {
        let times = match std::fs::read_to_string("/proc/stat") {
            Ok(text) => parse::parse_cpu_times(&text),
            Err(_) => None,
        };
        let Some(times) = times else {
            problems.push("CPU: 读不到 /proc/stat".to_string());
            // 这一次没有读数，留着上一次的差值基点。
            return None;
        };
        // 第一次采样没有差值，按 psutil 的惯例报 0。
        let percent = self
            .previous_cpu
            .and_then(|previous| parse::cpu_percent(previous, times))
            .unwrap_or(0.0);
        self.previous_cpu = Some(times);
        let loads = match std::fs::read_to_string("/proc/loadavg") {
            Ok(text) => parse::parse_loadavg(&text),
            Err(_) => None,
        }
        .unwrap_or_else(|| {
            problems.push("负载: 读不到 /proc/loadavg".to_string());
            (0.0, 0.0, 0.0)
        });
        let (load1, load5, load15) = loads;
        Some(HostCpu {
            percent,
            load1,
            load5,
            load15,
        })
    }
}

fn host_info(problems: &mut Vec<String>) -> HostInfo {
    let hostname =
        read_trimmed("/proc/sys/kernel/hostname", "主机名", problems).unwrap_or_default();
    let kernel_release =
        read_trimmed("/proc/sys/kernel/osrelease", "内核版本", problems).unwrap_or_default();
    let os_pretty_name = match std::fs::read_to_string("/etc/os-release") {
        Ok(text) => parse::parse_os_pretty_name(&text).unwrap_or_default(),
        Err(error) => {
            problems.push(format!("系统版本: 读不到 /etc/os-release（{error}）"));
            String::new()
        }
    };
    let uptime_seconds = match std::fs::read_to_string("/proc/uptime") {
        Ok(text) => parse::parse_uptime(&text),
        Err(_) => None,
    }
    .unwrap_or_else(|| {
        problems.push("开机时长: 读不到 /proc/uptime".to_string());
        0
    });
    HostInfo {
        hostname,
        os_pretty_name,
        kernel_release,
        cpu_count: cpu_count(),
        uptime_seconds,
    }
}

fn memory_info(problems: &mut Vec<String>) -> Option<HostMemory> {
    let info = match std::fs::read_to_string("/proc/meminfo") {
        Ok(text) => parse::parse_meminfo(&text),
        Err(_) => None,
    };
    let Some(info) = info else {
        problems.push("内存: 读不到 /proc/meminfo".to_string());
        return None;
    };
    Some(HostMemory {
        total_bytes: info.total_kb.saturating_mul(1024),
        available_bytes: info.available().saturating_mul(1024),
        used_bytes: info.used().saturating_mul(1024),
        used_percent: parse::percent(info.used(), info.total_kb),
        swap_total_bytes: info.swap_total_kb.saturating_mul(1024),
        swap_used_bytes: info
            .swap_total_kb
            .saturating_sub(info.swap_free_kb)
            .saturating_mul(1024),
    })
}

/// 逻辑核数，与 psutil 的 `os.cpu_count()` 同口径（`_SC_NPROCESSORS_ONLN`）；查不到时退回进程可用并行度。
fn cpu_count() -> u32 {
    nix::unistd::sysconf(nix::unistd::SysconfVar::_NPROCESSORS_ONLN)
        .ok()
        .flatten()
        .and_then(|count| u32::try_from(count).ok())
        .or_else(|| u32::try_from(std::thread::available_parallelism().ok()?.get()).ok())
        .unwrap_or(0)
}

fn read_trimmed(path: &str, what: &str, problems: &mut Vec<String>) -> Option<String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Some(text.trim().to_string()),
        Err(error) => {
            problems.push(format!("{what}: 读不到 {path}（{error}）"));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_means_the_default_and_absurd_values_are_clamped() {
        assert_eq!(interval(0), DEFAULT_INTERVAL);
        assert_eq!(interval(5_000), Duration::from_secs(5));
        assert_eq!(interval(1), MIN_INTERVAL);
        assert_eq!(interval(u32::MAX), MAX_INTERVAL);
    }
}
