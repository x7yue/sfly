//! `/proc` 与 `/etc/os-release` 的解析（#287）：只把文件内容变成数值。读文件、算差、组装消息在 [`super`]
//! 和 [`super::disk`] 里。
//!
//! 全是纯函数：残缺的行、少了的字段（老内核）、超出 u64 的数字、格式不对的内容各有明确的结果——这一项记进
//! `HostSnapshot.problems`，其余项照常上报，采集线程不会因为一个读不懂的文件退出或 panic。

use std::collections::HashSet;
use std::time::Duration;

/// 整台机器的 CPU 时间片（jiffies），口径同 psutil 的 `cpu_times()`。
///
/// `/proc/stat` 的 `guest` 已经计入 `user`、`guest_nice` 已经计入 `nice`，[`parse_cpu_times`] 已经减掉，
/// 这里不再包含它们（psutil 在 Linux 上也是这么做的，否则会重复计算）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct CpuTimes {
    pub user: u64,
    pub nice: u64,
    pub system: u64,
    pub idle: u64,
    pub iowait: u64,
    pub irq: u64,
    pub softirq: u64,
    pub steal: u64,
}

impl CpuTimes {
    /// 所有时间片之和。
    pub fn total(self) -> u64 {
        [
            self.user,
            self.nice,
            self.system,
            self.idle,
            self.iowait,
            self.irq,
            self.softirq,
            self.steal,
        ]
        .into_iter()
        .fold(0, u64::saturating_add)
    }

    /// 不是空闲的时间片：总量减去 idle 与 iowait（iowait 也算空闲，与 psutil 一致）。
    pub fn busy(self) -> u64 {
        self.total()
            .saturating_sub(self.idle)
            .saturating_sub(self.iowait)
    }
}

/// `/proc/stat` 里以 `cpu ` 开头的那一行（整机合计）。
///
/// 前四个字段（user、nice、system、idle）必须有，其余缺的当 0：4.0 以前的内核没有 iowait 之后的几项。
/// 任何一个出现的字段读不出来（不是数字、超出 u64）都返回 `None` —— 不清零、不猜，让这一轮报出问题。
pub(super) fn parse_cpu_times(text: &str) -> Option<CpuTimes> {
    let line = text.lines().find(|line| line.starts_with("cpu "))?;
    let fields: Vec<&str> = line.split_whitespace().skip(1).collect();
    let value = |index: usize| -> Option<u64> {
        match fields.get(index) {
            Some(text) => text.parse().ok(),
            // 前四个字段是必需的：少一个说明这行不可信，整行作废；再往后的老内核没有，缺了当 0。
            None if index < 4 => None,
            None => Some(0),
        }
    };
    let user = value(0)?;
    let nice = value(1)?;
    let system = value(2)?;
    let idle = value(3)?;
    let iowait = value(4)?;
    let irq = value(5)?;
    let softirq = value(6)?;
    let steal = value(7)?;
    let guest = value(8)?;
    let guest_nice = value(9)?;
    Some(CpuTimes {
        user: user.saturating_sub(guest),
        nice: nice.saturating_sub(guest_nice),
        system,
        idle,
        iowait,
        irq,
        softirq,
        steal,
    })
}

/// 两次读数之间整台机器的 CPU 使用率（百分数，1 位小数）：busy 的增量 ÷ 总量的增量。
///
/// 与 `sfly_std.resources.monitor_system` 的 `cpu_percent` 同一个 psutil 口径（非 percpu；idle 和 iowait
/// 都算空闲）。没有增量（同一份读数、计数器被清零或倒退）时为 `None`。
pub(super) fn cpu_percent(previous: CpuTimes, current: CpuTimes) -> Option<f64> {
    let total = current.total().checked_sub(previous.total())?;
    let busy = current.busy().checked_sub(previous.busy())?;
    if total == 0 {
        return None;
    }
    Some(round1(busy as f64 / total as f64 * 100.0))
}

/// 百分数，1 位小数（`monitor_system` 与 psutil 都是这个精度）。总量为 0 时是 0.0。
pub(super) fn percent(used: u64, total: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    round1(used as f64 / total as f64 * 100.0)
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// `/proc/stat` 里逐核那几行（`cpu0`、`cpu1`……）的条数，也就是逻辑核数。
///
/// 与 psutil 的 `os.cpu_count()` 同口径；整机合计那一行（`cpu `）不算。一条都数不出来（内容读不懂）时为
/// `None`，由调用方退回进程可用并行度。
pub(super) fn parse_cpu_count(text: &str) -> Option<u32> {
    let count = text
        .lines()
        .filter(|line| {
            line.strip_prefix("cpu")
                .and_then(|rest| rest.chars().next())
                .is_some_and(|first| first.is_ascii_digit())
        })
        .count();
    u32::try_from(count).ok().filter(|count| *count > 0)
}

/// `/proc/<pid>/stat` 里用到的一项（proc(5)）。时间片的单位是 [`USER_HZ`]，`rss_pages` 的单位是页。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ProcStat {
    /// 进程状态：`R` 运行、`S` 睡眠、`Z` 僵尸、`X` 已经退出……
    pub state: char,
    /// 进程组 ID，任务按它把进程归到一起。
    pub pgrp: i32,
    /// 用户态、内核态的时间片，以及已经回收的子进程留下的时间片。
    pub utime: u64,
    pub stime: u64,
    pub cutime: u64,
    pub cstime: u64,
    /// 常驻内存的页数（乘页大小才是字节）。
    pub rss_pages: u64,
}

impl ProcStat {
    /// 这个进程还在跑：僵尸（`Z`）和已经退出（`X`）的不算，它们还占着进程组的号。
    pub fn running(self) -> bool {
        !matches!(self.state, 'Z' | 'X')
    }

    /// CPU 时间片之和。
    ///
    /// 含 `cutime` / `cstime`（已经回收的子进程留下的时间）：进程组里一个成员中途退出时，它自己的
    /// `utime` / `stime` 就此消失，不含这两个字段的话总和会倒退。它们是子进程结束时被父进程回收之后
    /// 才累加到父进程上的，所以「成员退出」这一刻总和是连续的。
    pub fn ticks(self) -> u64 {
        [self.utime, self.stime, self.cutime, self.cstime]
            .into_iter()
            .fold(0, u64::saturating_add)
    }
}

/// `/proc/<pid>/stat` 的一行（进程中途退出、读不懂时为 `None`）。
///
/// comm 在括号里，可能含空格和 `)`，所以字段从**最后一个** `)` 之后开始切。用到的几个字段都必需：
/// 少了、不是数字、超出范围都返回 `None`——这一条跳过，不是这一轮的问题。
pub(super) fn parse_proc_stat(text: &str) -> Option<ProcStat> {
    let fields: Vec<&str> = text.rsplit_once(')')?.1.split_whitespace().collect();
    let field = |index: usize| -> Option<&str> { fields.get(index).copied() };
    Some(ProcStat {
        state: field(0)?.chars().next()?,
        pgrp: field(2)?.parse().ok()?,
        utime: field(11)?.parse().ok()?,
        stime: field(12)?.parse().ok()?,
        cutime: signed(field(13)?)?,
        cstime: signed(field(14)?)?,
        rss_pages: signed(field(21)?)?,
    })
}

/// 内核里是 s64 的字段（`cutime`、`cstime`、`rss`）：负数当 0，读不出来时为 `None`。
fn signed(text: &str) -> Option<u64> {
    let value: i64 = text.parse().ok()?;
    Some(u64::try_from(value).unwrap_or(0))
}

/// `/proc/<pid>/stat` 的时间片单位：USER_HZ。Linux 的 `/proc` 对所有架构都按 100 ticks/秒报，
/// 所以写死，不从 `getconf CLK_TCK` 读。
const USER_HZ: f64 = 100.0;

/// 一个任务的进程组两次采样之间的 CPU 占用（百分数，1 位小数）：占**整台机器**的比例，与
/// [`cpu_percent`] 同一尺度，两者可以直接比较。
///
/// `previous` 为空（第一次见到这个任务）、`elapsed` 为 0（两轮几乎同时采到）、`cores` 为 0 时为 `None`。
/// `current < previous` 按 0 算：离开进程组的成员会让总和变小，这时不报负数。
pub(super) fn task_cpu_percent(
    previous: Option<u64>,
    current: u64,
    elapsed: Duration,
    cores: u32,
) -> Option<f64> {
    let previous = previous?;
    let seconds = elapsed.as_secs_f64();
    if seconds <= 0.0 || cores == 0 {
        return None;
    }
    let ticks = current.saturating_sub(previous);
    Some(round1(
        ticks as f64 / USER_HZ / seconds * 100.0 / f64::from(cores),
    ))
}

/// `/proc/meminfo` 里用到的几项（kB，与文件里的单位相同）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct MemInfo {
    pub total_kb: u64,
    /// `MemAvailable` 缺失（4.0 以前的内核）时为 `None`。
    pub available_kb: Option<u64>,
    pub free_kb: u64,
    pub buffers_kb: u64,
    pub cached_kb: u64,
    pub swap_total_kb: u64,
    pub swap_free_kb: u64,
}

impl MemInfo {
    /// 不需要换出就能给新进程用的内存：有 `MemAvailable` 用它；没有时按 psutil 的老口径用 free + buffers + cached。
    pub fn available(self) -> u64 {
        self.available_kb.unwrap_or_else(|| {
            self.free_kb
                .saturating_add(self.buffers_kb)
                .saturating_add(self.cached_kb)
        })
    }

    /// 已用量：总量减去可用量，与 `monitor_system` 的 `mem_used_bytes` 同口径。
    pub fn used(self) -> u64 {
        self.total_kb.saturating_sub(self.available())
    }
}

/// `/proc/meminfo`。没有 `MemTotal` 或者它读不出来时返回 `None`（其余项缺了不影响）。
pub(super) fn parse_meminfo(text: &str) -> Option<MemInfo> {
    let mut info = MemInfo::default();
    let mut saw_total = false;
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let Some(name) = fields.next() else { continue };
        // 单位（kB）不管，值读不出来的一行整行跳过。
        let Some(value) = fields.next().and_then(|value| value.parse::<u64>().ok()) else {
            continue;
        };
        match name {
            "MemTotal:" => {
                info.total_kb = value;
                saw_total = true;
            }
            "MemAvailable:" => info.available_kb = Some(value),
            "MemFree:" => info.free_kb = value,
            "Buffers:" => info.buffers_kb = value,
            "Cached:" => info.cached_kb = value,
            "SwapTotal:" => info.swap_total_kb = value,
            "SwapFree:" => info.swap_free_kb = value,
            _ => {}
        }
    }
    saw_total.then_some(info)
}

/// `/proc/loadavg` 的前三个数：1、5、15 分钟平均负载。缺了或者不是有限非负数时为 `None`。
pub(super) fn parse_loadavg(text: &str) -> Option<(f64, f64, f64)> {
    let mut fields = text.split_whitespace();
    let mut value = || fields.next().and_then(|value| value.parse::<f64>().ok());
    let (one, five, fifteen) = (value()?, value()?, value()?);
    [one, five, fifteen]
        .iter()
        .all(|load| load.is_finite() && *load >= 0.0)
        .then_some((one, five, fifteen))
}

/// `/proc/uptime` 的第一个数：开机以来的秒数（小数向下取整）。读不懂时为 `None`。
pub(super) fn parse_uptime(text: &str) -> Option<u64> {
    let seconds: f64 = text.split_whitespace().next()?.parse().ok()?;
    (seconds.is_finite() && seconds >= 0.0).then_some(seconds as u64)
}

/// `/etc/os-release` 的 `PRETTY_NAME`，没有时用 `NAME`。引号去掉，空值当作没有。
pub(super) fn parse_os_pretty_name(text: &str) -> Option<String> {
    let mut name = None;
    let mut pretty = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = unquote(value.trim());
        if value.is_empty() {
            continue;
        }
        match key.trim() {
            "PRETTY_NAME" => pretty = Some(value.to_string()),
            "NAME" => name = Some(value.to_string()),
            _ => {}
        }
    }
    pretty.or(name)
}

fn unquote(value: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(inner) = value
            .strip_prefix(quote)
            .and_then(|value| value.strip_suffix(quote))
        {
            return inner;
        }
    }
    value
}

/// `/proc/mounts` 里一个值得统计的文件系统。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Mount {
    pub device: String,
    pub mount_point: String,
    pub fs_type: String,
}

/// 不统计的文件系统类型：伪文件系统（容量不是真的、由内存或内核提供）和只读镜像（squashfs，装系统的介质）。
///
/// 没有 `overlay`：容器里的根文件系统就是它，会满的正是容器的可写层，它不是伪文件系统。
const SKIPPED_FS_TYPES: &[&str] = &[
    "proc",
    "sysfs",
    "tmpfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "squashfs",
    "mqueue",
    "securityfs",
    "tracefs",
    "debugfs",
    "bpf",
    "configfs",
    "fusectl",
    "hugetlbfs",
    "pstore",
];

/// 按前缀跳过的文件系统类型：网络文件系统（读一次可能卡住，容量也不是这台机器的），以及集群文件系统。
const SKIPPED_FS_PREFIXES: &[&str] = &["nfs", "cifs", "smb3", "fuse.", "ceph", "afs", "9p"];

/// `/proc/mounts`：留下本机真实的文件系统，同一设备只留第一个挂载点。
///
/// 跳过的不只是按类型（[`SKIPPED_FS_TYPES`]、[`SKIPPED_FS_PREFIXES`]），还有设备不在 `/dev/` 下的——
/// 例外是 zfs 数据集（`tank/data`）和容器的 `overlay` 根，它们的容量是真的。
pub(super) fn parse_mounts(text: &str) -> Vec<Mount> {
    let mut mounts = Vec::new();
    let mut devices: HashSet<String> = HashSet::new();
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let (Some(device), Some(mount_point), Some(fs_type)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let device = unescape(device);
        let mount_point = unescape(mount_point);
        let fs_type = unescape(fs_type);
        if skip_fs_type(&fs_type) || !real_device(&device, &fs_type) {
            continue;
        }
        // 同一个设备挂在多个位置（bind mount、btrfs 子卷）只报一次。
        if !devices.insert(device.clone()) {
            continue;
        }
        mounts.push(Mount {
            device,
            mount_point,
            fs_type,
        });
    }
    mounts
}

fn skip_fs_type(fs_type: &str) -> bool {
    SKIPPED_FS_TYPES.contains(&fs_type)
        || SKIPPED_FS_PREFIXES
            .iter()
            .any(|prefix| fs_type.starts_with(prefix))
}

fn real_device(device: &str, fs_type: &str) -> bool {
    device.starts_with("/dev/") || matches!(fs_type, "zfs" | "overlay")
}

/// `/proc/mounts` 里的空格、制表符、换行和反斜杠按三位八进制转义（`\040` 等）；其余照原样。
pub(super) fn unescape(field: &str) -> String {
    let mut out = String::with_capacity(field.len());
    let mut chars = field.char_indices();
    while let Some((at, ch)) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let rest = &field[at + 1..];
        let octal: String = rest
            .chars()
            .take(3)
            .take_while(|digit| ('0'..='7').contains(digit))
            .collect();
        if octal.len() != 3 {
            // 不是转义序列：保留这个反斜杠，后面的字符照常处理。
            out.push('\\');
            continue;
        }
        let code = u32::from_str_radix(&octal, 8).unwrap_or(0);
        if let Some(decoded) = char::from_u32(code) {
            out.push(decoded);
        }
        for _ in 0..3 {
            chars.next();
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cpu_line_subtracts_the_guest_time_already_counted_in_user_and_nice() {
        let stat = "cpu  100 20 30 400 50 6 7 8 9 10\n\
                    cpu0 50 10 15 200 25 3 3 4 4 5\n\
                    intr 1\nctxt 2\n";
        let times = parse_cpu_times(stat).expect("整机那一行");
        assert_eq!(
            times,
            CpuTimes {
                user: 91,
                nice: 10,
                system: 30,
                idle: 400,
                iowait: 50,
                irq: 6,
                softirq: 7,
                steal: 8,
            }
        );
    }

    #[test]
    fn an_old_kernel_without_the_later_cpu_fields_reads_the_missing_ones_as_zero() {
        let times = parse_cpu_times("cpu  100 20 30 400\n").expect("四个字段的老格式");
        assert_eq!(times.iowait, 0);
        assert_eq!(times.steal, 0);
        assert_eq!(times.total(), 550);
        assert_eq!(times.busy(), 150);
    }

    #[test]
    fn a_cpu_line_with_too_few_fields_is_not_guessed() {
        for stat in ["cpu  1 2 3\n", "cpu  \n", "cpu0 1 2 3 4\n", "intr 0\n", ""] {
            assert_eq!(parse_cpu_times(stat), None, "{stat:?}");
        }
    }

    #[test]
    fn a_cpu_field_that_is_not_a_number_or_overflows_u64_voids_the_whole_line() {
        assert_eq!(parse_cpu_times("cpu  1 2 x 4\n"), None);
        assert_eq!(
            parse_cpu_times("cpu  1 2 3 4 5 6 7 8 9 18446744073709551616\n"),
            None
        );
        assert_eq!(parse_cpu_times("cpu  18446744073709551616 0 0 1\n"), None);
    }

    #[test]
    fn the_cpu_count_is_the_number_of_per_cpu_lines() {
        let stat = "cpu  1 2 3 4\ncpu0 1 2 3 4\ncpu1 1 2 3 4\ncpu10 1 2 3 4\nintr 0\n";
        assert_eq!(parse_cpu_count(stat), Some(3));
        // 整机那一行不算，只有它时数不出来。
        assert_eq!(parse_cpu_count("cpu  1 2 3 4\n"), None);
        // 读不懂的内容给 None，让调用方退回进程可用并行度。
        assert_eq!(parse_cpu_count(""), None);
        assert_eq!(parse_cpu_count("cpux 1 2 3 4\n"), None);
    }

    #[test]
    fn the_cpu_percent_is_the_psutil_formula_over_the_difference() {
        let before = parse_cpu_times("cpu 100 0 100 800 0 0 0 0\n").unwrap();
        let after = parse_cpu_times("cpu 300 0 100 900 0 0 0 0\n").unwrap();
        // (400 − 200) ÷ (1300 − 1000) = 66.66…
        assert_eq!(cpu_percent(before, after), Some(66.7));
    }

    #[test]
    fn the_cpu_percent_needs_a_positive_difference() {
        let times = parse_cpu_times("cpu 1 2 3 4\n").unwrap();
        assert_eq!(cpu_percent(times, times), None, "同一份读数");
        let later = parse_cpu_times("cpu 1 2 3 3\n").unwrap();
        assert_eq!(cpu_percent(times, later), None, "计数器倒退");
    }

    #[test]
    fn a_percent_is_rounded_to_one_decimal() {
        assert_eq!(percent(1, 3), 33.3);
        assert_eq!(percent(2, 3), 66.7);
        assert_eq!(percent(0, 0), 0.0);
        assert_eq!(percent(5, 5), 100.0);
    }

    #[test]
    fn a_complete_stat_line_reads_the_fields_we_need() {
        // pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt
        // utime stime cutime cstime priority nice num_threads itrealvalue starttime vsize rss
        let line = "1234 (python3) S 1 1234 1234 0 -1 4194560 100 0 0 0 12 34 5 6 20 0 1 0 999 12345678 67 0\n";
        let stat = parse_proc_stat(line).expect("完整的一行");
        assert_eq!(stat.state, 'S');
        assert_eq!(stat.pgrp, 1234);
        assert_eq!(stat.utime, 12);
        assert_eq!(stat.stime, 34);
        assert_eq!(stat.cutime, 5);
        assert_eq!(stat.cstime, 6);
        assert_eq!(stat.rss_pages, 67);
        assert!(stat.running());
        // 时间片之和含已回收子进程的时间。
        assert_eq!(stat.ticks(), 12 + 34 + 5 + 6);
    }

    #[test]
    fn the_comm_field_may_contain_spaces_and_parentheses() {
        // comm 是 `a b) (c`，包成 `(a b) (c)`：字段要从最后一个 ')' 之后开始切。
        let line = "7 (a b) (c) R 1 7 7 0 -1 0 0 0 0 0 1 2 3 4 20 0 1 0 9 100 5 0\n";
        let stat = parse_proc_stat(line).expect("带括号的 comm");
        assert_eq!(stat.state, 'R');
        assert_eq!(stat.pgrp, 7);
        assert_eq!(stat.utime, 1);
        assert_eq!(stat.stime, 2);
        assert_eq!(stat.rss_pages, 5);
    }

    #[test]
    fn a_stat_line_with_a_missing_field_or_garbage_is_not_guessed() {
        // 少了 rss：用到的字段有一个不在就不认。
        assert_eq!(
            parse_proc_stat("1 (x) S 1 1 1 0 -1 0 0 0 0 0 1 2 3 4 20 0 1 0 9 100\n"),
            None
        );
        // utime 不是数字。
        assert_eq!(
            parse_proc_stat("1 (x) S 1 1 1 0 -1 0 0 0 0 0 x 2 3 4 20 0 1 0 9 100 5\n"),
            None
        );
        // 溢出 u64。
        assert_eq!(
            parse_proc_stat(
                "1 (x) S 1 1 1 0 -1 0 0 0 0 0 18446744073709551616 2 3 4 20 0 1 0 9 100 5\n"
            ),
            None
        );
        // 空内容、没有 comm 的括号。
        assert_eq!(parse_proc_stat(""), None);
        assert_eq!(parse_proc_stat("1234 python3 S 1 1234\n"), None);
    }

    #[test]
    fn a_negative_cutime_counts_as_zero() {
        // 内核里 cutime / cstime 是 s64；负数（不可能出现）当 0，不整条作废。
        let line = "1 (x) S 1 1 1 0 -1 0 0 0 0 0 1 2 -3 -4 20 0 1 0 9 100 5\n";
        let stat = parse_proc_stat(line).expect("负的 cutime");
        assert_eq!(stat.cutime, 0);
        assert_eq!(stat.cstime, 0);
        assert_eq!(stat.ticks(), 3);
    }

    #[test]
    fn a_zombie_is_not_running() {
        for state in ['Z', 'X'] {
            assert!(
                !parse_proc_stat(&format!(
                    "1 (x) {state} 1 1 1 0 0 0 0 0 0 0 1 2 3 4 20 0 1 0 9 100 5\n"
                ))
                .expect("僵尸也读得出来")
                .running()
            );
        }
        assert!(
            parse_proc_stat("1 (x) S 1 1 1 0 0 0 0 0 0 0 1 2 3 4 20 0 1 0 9 100 5\n")
                .expect("睡眠中的进程")
                .running()
        );
    }

    #[test]
    fn the_task_cpu_percent_needs_a_previous_sample() {
        assert_eq!(task_cpu_percent(None, 100, Duration::from_secs(1), 4), None);
    }

    #[test]
    fn the_task_cpu_percent_is_the_tick_difference_over_the_span_and_the_cores() {
        // 50 个时间片 ÷ 100 ticks/秒 = 0.5 秒的 CPU，摊到 1 秒、4 核上是 12.5%。
        assert_eq!(
            task_cpu_percent(Some(100), 150, Duration::from_secs(1), 4),
            Some(12.5)
        );
        // 4 个核全部跑满：一秒里 400 个时间片。
        assert_eq!(
            task_cpu_percent(Some(0), 400, Duration::from_secs(1), 4),
            Some(100.0)
        );
        // 同样 50 个时间片，压在一半的时间（500ms）、单核上：0.5 秒的 CPU 摊到 0.5 秒就是 100%。
        assert_eq!(
            task_cpu_percent(Some(0), 50, Duration::from_millis(500), 1),
            Some(100.0)
        );
    }

    #[test]
    fn the_task_cpu_percent_needs_a_span_and_cores() {
        assert_eq!(task_cpu_percent(Some(1), 2, Duration::ZERO, 4), None);
        assert_eq!(
            task_cpu_percent(Some(1), 2, Duration::from_secs(1), 0),
            None
        );
    }

    #[test]
    fn a_task_that_lost_ticks_does_not_report_a_negative_cpu_percent() {
        // 离开进程组的成员会让总和变小：按 0 算，不出负数、不出 NaN。
        assert_eq!(
            task_cpu_percent(Some(200), 100, Duration::from_secs(1), 4),
            Some(0.0)
        );
    }

    #[test]
    fn meminfo_uses_mem_available_for_the_used_amount() {
        let text = "MemTotal:       16331704 kB\n\
                    MemFree:          931752 kB\n\
                    MemAvailable:    9542860 kB\n\
                    Buffers:          141008 kB\n\
                    Cached:          7026060 kB\n\
                    SwapTotal:       8388604 kB\n\
                    SwapFree:        8388604 kB\n\
                    HugePages_Total:       0\n";
        let info = parse_meminfo(text).expect("有 MemTotal");
        assert_eq!(info.total_kb, 16_331_704);
        assert_eq!(info.available(), 9_542_860);
        assert_eq!(info.used(), 16_331_704 - 9_542_860);
        assert_eq!(info.swap_total_kb, 8_388_604);
    }

    #[test]
    fn meminfo_without_mem_available_falls_back_to_free_buffers_and_cached() {
        let text =
            "MemTotal: 16331704 kB\nMemFree: 931752 kB\nBuffers: 141008 kB\nCached: 7026060 kB\n";
        let info = parse_meminfo(text).expect("有 MemTotal");
        assert_eq!(info.available_kb, None);
        assert_eq!(info.available(), 931_752 + 141_008 + 7_026_060);
    }

    #[test]
    fn meminfo_without_a_readable_total_is_not_guessed() {
        assert_eq!(parse_meminfo("MemFree: 1 kB\n"), None);
        assert_eq!(parse_meminfo("MemTotal: 18446744073709551616 kB\n"), None);
        assert_eq!(parse_meminfo(""), None);
    }

    #[test]
    fn loadavg_reads_the_three_loads() {
        assert_eq!(
            parse_loadavg("0.42 0.55 0.61 2/1234 56789\n"),
            Some((0.42, 0.55, 0.61))
        );
        assert_eq!(parse_loadavg("0.42 0.55\n"), None);
        assert_eq!(parse_loadavg("a b c\n"), None);
        assert_eq!(parse_loadavg("-1 0 0\n"), None);
    }

    #[test]
    fn uptime_reads_the_seconds_before_the_decimal() {
        assert_eq!(parse_uptime("12345.67 98765.43\n"), Some(12_345));
        assert_eq!(parse_uptime("abc 0\n"), None);
        assert_eq!(parse_uptime("-1.5 0\n"), None);
        assert_eq!(parse_uptime("1e400 0\n"), None, "超出 f64 的值");
    }

    #[test]
    fn os_release_prefers_the_pretty_name_without_quotes() {
        let text = "NAME=\"Ubuntu\"\nVERSION=\"24.04.2 LTS (Noble Numbat)\"\n\
                    PRETTY_NAME=\"Ubuntu 24.04.2 LTS\"\nID=ubuntu\n";
        assert_eq!(
            parse_os_pretty_name(text).as_deref(),
            Some("Ubuntu 24.04.2 LTS")
        );
    }

    #[test]
    fn os_release_falls_back_to_the_name_and_ignores_empty_values() {
        assert_eq!(
            parse_os_pretty_name("NAME='Debian GNU/Linux'\n").as_deref(),
            Some("Debian GNU/Linux")
        );
        assert_eq!(
            parse_os_pretty_name("NAME=Alpine\nPRETTY_NAME=\"\"\n").as_deref(),
            Some("Alpine")
        );
        assert_eq!(parse_os_pretty_name("ID=alpine\n"), None);
    }

    #[test]
    fn mounts_keep_local_filesystems_once_per_device() {
        let text = "/dev/sda1 / ext4 rw,relatime 0 0\n\
                    proc /proc proc rw 0 0\n\
                    sysfs /sys sysfs rw 0 0\n\
                    tmpfs /run tmpfs rw 0 0\n\
                    /dev/sda1 /boot ext4 rw 0 0\n\
                    /dev/sdb1 /mnt/data\\040disk xfs rw 0 0\n\
                    server:/export /mnt/nfs nfs4 rw 0 0\n\
                    /dev/sdc1 /mnt/smb cifs rw 0 0\n\
                    tank/data /tank zfs rw 0 0\n\
                    overlay / overlay rw,lowerdir=/x 0 0\n\
                    rootfs /init rootfs rw 0 0\n";
        let mounts = parse_mounts(text);
        let points: Vec<&str> = mounts
            .iter()
            .map(|mount| mount.mount_point.as_str())
            .collect();
        assert_eq!(points, ["/", "/mnt/data disk", "/tank", "/"]);
        assert_eq!(mounts[1].device, "/dev/sdb1");
        assert_eq!(mounts[1].fs_type, "xfs");
    }

    #[test]
    fn mounts_skip_the_network_and_pseudo_types_by_prefix() {
        for fs_type in [
            "nfs",
            "nfs4",
            "cifs",
            "smb3",
            "fuse.sshfs",
            "fuse.glusterfs",
        ] {
            let line = format!("/dev/sda1 /mnt {fs_type} rw 0 0\n");
            assert!(parse_mounts(&line).is_empty(), "{fs_type}");
        }
    }

    #[test]
    fn unescape_decodes_the_three_digit_octal_escapes() {
        assert_eq!(unescape("/mnt/data\\040disk"), "/mnt/data disk");
        assert_eq!(unescape("/mnt/tab\\011here"), "/mnt/tab\there");
        assert_eq!(unescape("/mnt/back\\134slash"), "/mnt/back\\slash");
        assert_eq!(unescape("/mnt/new\\012line"), "/mnt/new\nline");
    }

    #[test]
    fn unescape_leaves_anything_that_is_not_an_escape_alone() {
        assert_eq!(unescape("/mnt/plain"), "/mnt/plain");
        assert_eq!(unescape("/mnt/back\\slash"), "/mnt/back\\slash");
        assert_eq!(unescape("/mnt/short\\04"), "/mnt/short\\04");
        assert_eq!(unescape("/mnt/\\9"), "/mnt/\\9");
    }
}
