//! 主机快照（#287）：定时采集 Agent 所在机器的 CPU、内存、磁盘和每个正在执行的任务的进程占用，作为
//! `AgentMessage.host_snapshot` 发给控制面。
//!
//! - 采集在单独的阻塞线程里做（读 `/proc`、statvfs 都不进异步运行时）：`serve` 只从这个模块的通道里取成品。
//! - 不放进 Heartbeat：心跳是租约协议的一部分，采集慢或卡住不能推迟续约。
//! - 只在连上时采：断线期间采了也没处发；连上之后先采一次，之后按 `Welcome.host_snapshot_interval_ms`
//!   的间隔按固定节奏采（0 用 [`DEFAULT_INTERVAL`]）。

mod disk;
mod parse;

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use tokio::sync::mpsc::UnboundedSender;

use crate::clock;
use crate::process_tree;
use crate::proto::{HostCpu, HostInfo, HostMemory, HostProblem, HostSnapshot, HostTaskUsage};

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
    /// 每个正在执行的任务上一轮的采样点：`(task_id, attempt) → (时刻, 时间片之和)`，算任务的 CPU 用。
    task_points: BTreeMap<(String, u32), TaskPoint>,
}

/// 一个任务进程组上一轮的采样点。
struct TaskPoint {
    at: Instant,
    /// 组里全部进程的 `utime + stime + cutime + cstime` 之和（见 [`parse::ProcStat::ticks`]）。
    ticks: u64,
}

impl Sampler {
    fn new() -> Sampler {
        Sampler {
            previous_cpu: None,
            task_points: BTreeMap::new(),
        }
    }

    fn snapshot(&mut self, disks: &mut disk::Disks) -> HostSnapshot {
        let mut problems = Vec::new();
        // 每轮算一次：整机信息与任务占用用的是同一批核数。
        let cores = cpu_count();
        let host = host_info(&mut problems, cores);
        let cpu = self.cpu(&mut problems);
        let memory = memory_info(&mut problems);
        let disk_list = disks.sample(&mut problems);
        let tasks = self.tasks(&mut problems, cores);
        let now = clock::Reading::now();
        HostSnapshot {
            agent_time_unix_ms: now.agent_time_ms,
            monotonic_ms: now.monotonic_ms,
            host: Some(host),
            cpu,
            memory,
            disks: disk_list,
            tasks,
            problems: problems
                .into_iter()
                .map(|text| HostProblem { text })
                .collect(),
        }
    }

    /// 每个正在执行的任务的进程占用（#287）：一次扫 `/proc`，按进程组归到任务上。
    ///
    /// 采不到时返回空：proto3 的 repeated 分不出「这次没采到」和「一个任务都没跑」，字段不出现，
    /// 控制面只在带了它的时候覆盖上一份。单个进程读失败（它正好退出）不算问题。
    fn tasks(&mut self, problems: &mut Vec<String>, cores: u32) -> Vec<HostTaskUsage> {
        let groups = process_tree::task_groups();
        if groups.is_empty() {
            // 没有正在执行的任务：基点也不用留，下次再出现就是第一次。
            self.task_points.clear();
            return Vec::new();
        }
        let scanned = match scan_proc() {
            Ok(scanned) => scanned,
            Err(error) => {
                problems.push(format!("任务占用: 读不到 /proc（{error}）"));
                // 这一次没有读数，和整机的 CPU 一样留着基点，下一轮的差值仍是两个采样点之间的距离。
                return Vec::new();
            }
        };
        self.task_usage(&groups, &scanned, page_size(), Instant::now(), cores)
    }

    /// [`Sampler::tasks`] 的后半段：把这一轮的合计变成 `HostTaskUsage`，并更新基点。
    ///
    /// 这一轮没出现的 `(task_id, attempt)` 丢掉基点（下次再出现就是第一次）：任务结束、执行器还没启动时
    /// 都会看不见它。拆出来是为了单测能直接喂一份扫描结果。
    fn task_usage(
        &mut self,
        groups: &[(i32, String, u32)],
        scanned: &[parse::ProcStat],
        page_size: u64,
        now: Instant,
        cores: u32,
    ) -> Vec<HostTaskUsage> {
        let mut points = BTreeMap::new();
        let mut usages = Vec::new();
        for usage in group_usage(groups, scanned, page_size) {
            let key = (usage.task_id.clone(), usage.attempt);
            let previous = self.task_points.get(&key);
            let cpu_percent = parse::task_cpu_percent(
                previous.map(|point| point.ticks),
                usage.ticks,
                previous.map_or(Duration::ZERO, |point| {
                    now.saturating_duration_since(point.at)
                }),
                cores,
            );
            points.insert(
                key,
                TaskPoint {
                    at: now,
                    ticks: usage.ticks,
                },
            );
            usages.push(HostTaskUsage {
                task_id: usage.task_id,
                attempt: usage.attempt,
                processes: usage.processes,
                cpu_percent,
                rss_bytes: usage.rss_bytes,
            });
        }
        // 整张表换掉：这一轮没出现的任务连同基点一起消失。
        self.task_points = points;
        usages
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

/// 一个任务进程组在这一轮扫描里的合计（[`group_usage`] 的结果，还没和上一轮的基点相减）。
#[derive(Debug)]
struct GroupUsage {
    task_id: String,
    attempt: u32,
    processes: u32,
    /// 组里全部进程的时间片之和，含已经回收的子进程留下的时间（见 [`parse::ProcStat::ticks`]）。
    ticks: u64,
    rss_bytes: u64,
}

/// 把一次 `/proc` 扫描的结果按进程组归到正在执行的任务上。
///
/// 僵尸（`Z`）和已经退出（`X`）的进程不算：任务收尾时它们还占着进程组的号，进程数和内存都不该算进去。
/// 一个成员都没找到的组不报（任务正在收尾，这一份里没有它）。结果按 `(task_id, attempt)` 排序，顺序稳定。
fn group_usage(
    groups: &[(i32, String, u32)],
    scanned: &[parse::ProcStat],
    page_size: u64,
) -> Vec<GroupUsage> {
    let mut usages: Vec<GroupUsage> = groups
        .iter()
        .filter_map(|(pgid, task_id, attempt)| {
            let members = scanned
                .iter()
                .filter(|stat| stat.pgrp == *pgid && stat.running());
            let mut processes: u32 = 0;
            let mut ticks: u64 = 0;
            let mut rss_pages: u64 = 0;
            for stat in members {
                processes = processes.saturating_add(1);
                ticks = ticks.saturating_add(stat.ticks());
                rss_pages = rss_pages.saturating_add(stat.rss_pages);
            }
            (processes > 0).then(|| GroupUsage {
                task_id: task_id.clone(),
                attempt: *attempt,
                processes,
                ticks,
                rss_bytes: rss_pages.saturating_mul(page_size),
            })
        })
        .collect();
    usages.sort_by(|a, b| (&a.task_id, a.attempt).cmp(&(&b.task_id, b.attempt)));
    usages
}

/// 扫一遍 `/proc`：每个数字名字的目录读一次 `stat`。读不到（进程正好退出）、读不懂的那一条跳过。
///
/// 只扫一遍：所有任务的进程组共用这一次的结果，不是每个任务扫一遍。`/proc` 本身读不到时返回错误，
/// 由调用方记进 `problems`。
fn scan_proc() -> io::Result<Vec<parse::ProcStat>> {
    let mut stats = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(format!("/proc/{name}/stat")) else {
            continue;
        };
        if let Some(stat) = parse::parse_proc_stat(&text) {
            stats.push(stat);
        }
    }
    Ok(stats)
}

/// 页大小：`rss` 的单位。取不到时按 4096（最常见的页大小）。
fn page_size() -> u64 {
    #[cfg(unix)]
    {
        let size = nix::unistd::sysconf(nix::unistd::SysconfVar::PAGE_SIZE);
        if let Ok(Some(size)) = size
            && let Ok(size) = u64::try_from(size)
        {
            return size;
        }
    }
    4096
}

fn host_info(problems: &mut Vec<String>, cores: u32) -> HostInfo {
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
        cpu_count: cores,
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

/// 逻辑核数：数 `/proc/stat` 里逐核那几行，与 psutil 的 `os.cpu_count()` 同口径；数不出来时退回进程可用并行度。
fn cpu_count() -> u32 {
    std::fs::read_to_string("/proc/stat")
        .ok()
        .and_then(|text| parse::parse_cpu_count(&text))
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

    /// 扫描结果里的一项：状态、进程组和三个时间片（`cutime` / `cstime` 当 0）。
    fn stat(pgrp: i32, state: char, utime: u64, stime: u64, rss_pages: u64) -> parse::ProcStat {
        parse::ProcStat {
            state,
            pgrp,
            utime,
            stime,
            cutime: 0,
            cstime: 0,
            rss_pages,
        }
    }

    fn group(pgid: i32, task_id: &str, attempt: u32) -> (i32, String, u32) {
        (pgid, task_id.to_string(), attempt)
    }

    #[test]
    fn a_group_counts_its_members_and_sums_their_memory_and_time() {
        let groups = [group(10, "task-a", 1)];
        let scanned = [
            stat(10, 'S', 1, 0, 100),
            stat(10, 'R', 2, 3, 50),
            // 别的进程组（Agent 自己、能力调用的进程）不算。
            stat(11, 'S', 5, 5, 999),
        ];
        let usages = group_usage(&groups, &scanned, 4096);
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].task_id, "task-a");
        assert_eq!(usages[0].attempt, 1);
        assert_eq!(usages[0].processes, 2);
        assert_eq!(usages[0].rss_bytes, 150 * 4096);
        assert_eq!(usages[0].ticks, 6);
    }

    #[test]
    fn zombies_are_not_members_and_a_group_left_with_none_is_not_reported() {
        let groups = [group(10, "task-a", 1), group(20, "task-b", 2)];
        let scanned = [
            // task-a：一个还在跑，一个已经是僵尸（进程组的号还被占着）。
            stat(10, 'S', 1, 0, 100),
            stat(10, 'Z', 9, 9, 999),
            // task-b：成员都已经退出，这一份里不报它。
            stat(20, 'X', 0, 0, 0),
        ];
        let usages = group_usage(&groups, &scanned, 4096);
        assert_eq!(usages.len(), 1, "{usages:?}");
        assert_eq!(usages[0].task_id, "task-a");
        assert_eq!(usages[0].processes, 1);
        assert_eq!(
            usages[0].rss_bytes,
            100 * 4096,
            "僵尸的页不算（它已经释放了内存）"
        );
        assert_eq!(usages[0].ticks, 1, "僵尸的时间片不算");
    }

    #[test]
    fn the_usages_are_sorted_by_task_and_attempt() {
        let groups = [
            group(30, "task-b", 1),
            group(10, "task-b", 2),
            group(20, "task-a", 3),
        ];
        let scanned = [
            stat(10, 'S', 1, 0, 1),
            stat(20, 'S', 1, 0, 1),
            stat(30, 'S', 1, 0, 1),
        ];
        let usages = group_usage(&groups, &scanned, 4096);
        let order: Vec<(&str, u32)> = usages
            .iter()
            .map(|usage| (usage.task_id.as_str(), usage.attempt))
            .collect();
        assert_eq!(order, [("task-a", 3), ("task-b", 1), ("task-b", 2)]);
    }

    #[test]
    fn the_first_round_of_a_task_has_no_cpu_percent_and_the_second_one_does() {
        let mut sampler = Sampler::new();
        let groups = [group(10, "task-a", 1)];
        let started = Instant::now();

        let first = sampler.task_usage(&groups, &[stat(10, 'S', 10, 0, 1)], 4096, started, 4);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].cpu_percent, None, "第一次采样没有差值：{first:?}");

        // 一秒之后 50 个时间片（0.5 秒的 CPU）：摊到 4 核上是 12.5%。
        let later = started + Duration::from_secs(1);
        let second = sampler.task_usage(&groups, &[stat(10, 'S', 60, 0, 1)], 4096, later, 4);
        assert_eq!(second[0].cpu_percent, Some(12.5), "{second:?}");
    }

    #[test]
    fn a_task_point_is_dropped_while_the_task_is_not_in_the_snapshot() {
        let mut sampler = Sampler::new();
        let groups = [group(10, "task-a", 1)];
        let started = Instant::now();
        sampler.task_usage(&groups, &[stat(10, 'S', 10, 0, 1)], 4096, started, 4);
        assert_eq!(sampler.task_points.len(), 1);

        // 这一轮一个成员都没找到（任务正在收尾）：不报它，基点也不留。
        let empty = sampler.task_usage(&groups, &[], 4096, started, 4);
        assert!(empty.is_empty(), "{empty:?}");
        assert!(sampler.task_points.is_empty());

        // 再出现就是第一次：CPU 为空，不是拿很久以前的基点去减。
        let again = sampler.task_usage(
            &groups,
            &[stat(10, 'S', 60, 0, 1)],
            4096,
            started + Duration::from_secs(1),
            4,
        );
        assert_eq!(again[0].cpu_percent, None, "{again:?}");
    }

    #[test]
    fn a_task_whose_group_is_gone_loses_its_point_too() {
        let mut sampler = Sampler::new();
        let started = Instant::now();
        sampler.task_usage(
            &[group(10, "task-a", 1)],
            &[stat(10, 'S', 10, 0, 1)],
            4096,
            started,
            4,
        );
        sampler.task_usage(
            &[group(20, "task-b", 1)],
            &[stat(20, 'S', 10, 0, 1)],
            4096,
            started,
            4,
        );
        let keys: Vec<_> = sampler.task_points.keys().cloned().collect();
        assert_eq!(keys, [("task-b".to_string(), 1)]);
    }
}
