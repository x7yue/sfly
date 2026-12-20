// 产品代码可以 sleep（重连退避、轮询）；clippy.toml 里禁 sleep 是给测试 crate 的（#432）。
#![allow(clippy::disallowed_methods)]

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context as _;
use clap::{CommandFactory, Parser};
use sfly_agent::environment::{self, EnvironmentError};
use sfly_agent::home;
use sfly_agent::logs::DEFAULT_TELEMETRY_QUEUE_BYTES;
use sfly_agent::metrics::{DEFAULT_METRIC_QUEUE_POINTS, MAX_METRIC_QUEUE_POINTS};
use sfly_agent::peer;
use sfly_agent::retention;
use sfly_agent::secret::Secret;
use sfly_agent::update::{self, SelfUpdate, Trial, TrialFailed};
use sfly_agent::{
    AGENT_VERSION, Config, DEFAULT_SLOTS, DEFAULT_TERMINATE_GRACE, REJECTED_RETRY_MAX,
    REJECTED_RETRY_MIN, run,
};

/// sfly Agent。
///
/// 标准输出每行一个 JSON 事件（例如每次连上控制面时的 `{"event":"welcome","name":"..."}`），
/// 日志写到标准错误。
///
/// 共享 venv、工作目录和 dev socket 默认都在 `SFLY_HOME`（默认 `~/.sfly`）下；
/// 启动时读取 `$SFLY_HOME/agent.env`（每行 `SFLY_*=值`），命令行参数和环境变量优先。
///
/// 镜像：默认用控制面下发的 PyPI 镜像和 GitHub Release 镜像；`--index-url`、`--github-release-mirror`、
/// `--python-install-mirror` 在本机覆盖它们。优先级：命令行参数 > 环境变量 > `agent.env` > 控制面下发；
/// Python 下载镜像没有覆盖时从（覆盖后的）GitHub Release 镜像推导。
// 没有 `Debug`：`server`、`index_url` 等可以带用户名和密码，`{args:?}` 会原样写出去（#733）；也没有谁需要打印它。
#[derive(Parser)]
#[command(version, args_override_self = true)]
struct Args {
    /// 控制面 Agent 网关地址。
    #[arg(
        long,
        env = "SFLY_SERVER",
        default_value = "http://127.0.0.1:50051",
        hide_env_values = true
    )]
    server: String,
    /// Agent 名称，在项目内唯一（项目由凭据决定）。
    #[arg(long, env = "SFLY_AGENT_NAME")]
    name: String,
    /// Agent 凭据（`sfly_agt_` 开头，管理员在控制台或用 `sfly agent credentials issue` 为这台 Agent 签发；
    /// 安装脚本写进 `agent.env` 的 `SFLY_TOKEN`）。控制面只接受按台签发的 Agent 凭据（#848 起共享令牌和不带凭据的连接都被拒绝）。
    /// 用环境变量或 `agent.env` 传，不要写在命令行参数里（进程列表看得到）。
    #[arg(long, env = "SFLY_TOKEN", hide_env_values = true)]
    token: Option<Secret>,
    /// 被控制面拒绝（凭据无效或被吊销、名字和凭据不一致、Agent 被停用……）之后的重试等待：起点，毫秒（翻倍）。
    #[arg(long, env = "SFLY_REJECTED_RETRY_MIN_MS", default_value_t = REJECTED_RETRY_MIN.as_millis() as u64, hide = true)]
    rejected_retry_min_ms: u64,
    /// 被控制面拒绝之后的重试等待：封顶，毫秒。
    #[arg(long, env = "SFLY_REJECTED_RETRY_MAX_MS", default_value_t = REJECTED_RETRY_MAX.as_millis() as u64, hide = true)]
    rejected_retry_max_ms: u64,
    /// 只在测试中使用：被控制面拒绝之后的重试等待加不加抖动（默认加：每次等待取算出来的时长的一半到全部，
    /// 很多台 Agent 同时被拒绝时不按同一个节奏一起重试）。
    #[arg(long, env = "SFLY_REJECTED_RETRY_JITTER", default_value_t = true, value_parser = clap::builder::BoolishValueParser::new(), hide = true)]
    rejected_retry_jitter: bool,
    /// 供其它 Agent 连接的端口（ADR 0019，在所有网卡上监听）；0 由系统分配。被占用时 Agent 照常执行任务，
    /// 只是它的能力不能被其它 Agent 调用。调用要带控制面签的票据；不加密，只应在内网使用。
    #[arg(long, env = "SFLY_LISTEN_PORT", default_value_t = peer::DEFAULT_LISTEN_PORT)]
    listen_port: u16,
    /// 其它 Agent 连接这台 Agent 用的对外地址（IP 地址或主机名，不带端口）；默认用控制面看到的连接来源地址。
    /// 机器有多块网卡或经过地址转换时设置。
    #[arg(long, env = "SFLY_PUBLIC_ADDRESS", value_parser = peer::parse_public_address)]
    public_address: Option<String>,
    /// 并发槽位数：同时执行的任务上限。
    #[arg(long, env = "SFLY_SLOTS", default_value_t = DEFAULT_SLOTS, value_parser = clap::value_parser!(u32).range(1..))]
    slots: u32,
    /// 共享 venv 路径（节点包和 SDK 运行时都装在这里，与 Agent 自身隔离）；默认 `$SFLY_HOME/venv`。
    #[arg(long, env = "SFLY_VENV")]
    venv: Option<PathBuf>,
    /// 任务工作目录的根目录（每个任务一个子目录）；默认 `$SFLY_HOME/work`。
    #[arg(long, env = "SFLY_WORK_DIR")]
    work_dir: Option<PathBuf>,
    /// 后台进程目录的根目录（每次运行一个子目录，节点启动的后台进程的日志放在这里，和任务目录按同一个保留期清理）；
    /// 默认 `$SFLY_HOME/procs`。
    #[arg(long, env = "SFLY_PROCS_DIR")]
    procs_dir: Option<PathBuf>,
    /// 任务目录在结果被控制面确认后保留多久，例如 `30m`、`24h`、`7d`；`0` 表示立即删除。
    /// Agent 启动时和之后每小时删除超过保留期的任务目录；保留期按真实流逝的时长算，不受修改系统时间影响，
    /// Agent 重启后已有的目录从启动时重新算起。
    #[arg(long, env = "SFLY_TASK_DIR_RETENTION", default_value = "7d", value_parser = retention::parse_retention)]
    task_dir_retention: Duration,
    /// 两次扫描工作目录的间隔秒数。
    #[arg(long, env = "SFLY_TASK_DIR_SWEEP_INTERVAL", default_value_t = retention::SWEEP_INTERVAL.as_secs(), hide = true)]
    task_dir_sweep_interval: u64,
    /// PyPI 镜像地址（简单索引），覆盖控制面下发的 PyPI 镜像：Agent 所有访问 PyPI 的 uv 调用
    /// （安装节点包依赖）都用它。
    #[arg(long, env = "SFLY_INDEX_URL", hide_env_values = true)]
    index_url: Option<String>,
    /// GitHub Release 镜像地址（例如 https://mirrors.ustc.edu.cn/github-release），覆盖控制面下发的：
    /// 安装和更新 uv 用它；没有 `--python-install-mirror` 时 Python 也从它下载。
    #[arg(long, env = "SFLY_GITHUB_RELEASE_MIRROR", hide_env_values = true)]
    github_release_mirror: Option<String>,
    /// Python 下载镜像（直接作为 `UV_PYTHON_INSTALL_MIRROR`，
    /// 例如 https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone/），
    /// 优先于从 GitHub Release 镜像推导的地址。
    #[arg(long, env = "SFLY_PYTHON_INSTALL_MIRROR", hide_env_values = true)]
    python_install_mirror: Option<String>,
    /// 下载和运行 uv 安装脚本时 curl、wget 带的 User-Agent；默认 `sfly-agent/<版本>`。
    /// 镜像站可能封禁 curl、wget 的默认 User-Agent，可以换成能看出机构或用途的值（例如 `acme-lab-sfly/1.0`）。
    #[arg(long, env = "SFLY_USER_AGENT", value_parser = environment::parse_user_agent)]
    user_agent: Option<String>,
    /// uv 可执行文件（创建共享 venv、安装节点包用）；指定时 Agent 不管理 uv。
    /// 默认 `$SFLY_HOME/bin/uv`，不存在时从 GitHub Release 镜像安装（见 `--github-release-mirror`）。
    #[arg(long, env = "SFLY_UV")]
    uv: Option<PathBuf>,
    /// Agent 的本地 socket（Unix domain socket，只有本机同一用户可以连接）：`sfly dev` 加载开发版本、
    /// 节点调用 Agent 能力都经过它；默认 `<work_dir>/agent.sock`。
    #[arg(long = "dev-socket", env = "SFLY_DEV_SOCKET")]
    local_socket: Option<PathBuf>,
    /// 任务超时或被取消时，从优雅终止（SIGTERM）到强制杀掉进程树的宽限秒数。
    #[arg(long, env = "SFLY_TERMINATE_GRACE", default_value_t = DEFAULT_TERMINATE_GRACE.as_secs())]
    terminate_grace: u64,
    /// 共享 venv 不存在时用 `uv venv --python <PYTHON>` 创建（版本号或解释器路径）；默认 3.13，
    /// Python 从 Python 下载镜像下载（见 `--python-install-mirror`）。
    #[arg(long, env = "SFLY_PYTHON")]
    python: Option<String>,
    /// 与控制面断开期间最多排队的日志字节数，超出后丢弃新的日志。
    #[arg(long, env = "SFLY_LOG_QUEUE_BYTES", default_value_t = DEFAULT_TELEMETRY_QUEUE_BYTES, hide = true)]
    log_queue_bytes: usize,
    /// 与控制面断开期间最多排队的指标点数，超出后丢弃最早的点。
    #[arg(
        long,
        env = "SFLY_METRIC_QUEUE_POINTS",
        default_value_t = DEFAULT_METRIC_QUEUE_POINTS,
        value_parser = metric_queue_points,
        hide = true
    )]
    metric_queue_points: usize,
    /// 只在测试中使用：转发器每秒最多处理这么多字节的标准输出 / 标准错误 / 事件管道内容（0 = 不限制），模拟转发跟不上节点的输出。
    #[arg(long, env = "SFLY_LOG_FORWARD_RATE", default_value_t = 0, hide = true)]
    log_forward_rate: u64,
    /// 只在测试中使用：连上之后撑过这么多毫秒才算连得稳、重连的等待才回到最短。
    #[arg(long, env = "SFLY_STABLE_CONNECTION_MS", default_value_t = sfly_agent::STABLE_CONNECTION.as_millis() as u64, hide = true)]
    stable_connection_ms: u64,
    /// 只在测试中使用：缩短连接探测的间隔和超时、建连超时（毫秒）。
    #[arg(long, env = "SFLY_KEEPALIVE_INTERVAL_MS", default_value_t = sfly_agent::Link::default().keepalive_interval.as_millis() as u64, hide = true)]
    keepalive_interval_ms: u64,
    #[arg(long, env = "SFLY_KEEPALIVE_TIMEOUT_MS", default_value_t = sfly_agent::Link::default().keepalive_timeout.as_millis() as u64, hide = true)]
    keepalive_timeout_ms: u64,
    #[arg(long, env = "SFLY_CONNECT_TIMEOUT_MS", default_value_t = sfly_agent::Link::default().connect_timeout.as_millis() as u64, hide = true)]
    connect_timeout_ms: u64,
    /// 自更新下载新二进制时，连接建立后等待数据的超时秒数（每次读取）；超时算「更新失败」，下一次握手后重试。
    #[arg(long, env = "SFLY_UPDATE_READ_TIMEOUT", default_value_t = sfly_agent::update::DEFAULT_READ_TIMEOUT.as_secs(), hide = true)]
    update_read_timeout: u64,
    /// 上传任务产物时，一个请求这么多秒没有进展（连接、请求体被对方收下、等响应）就算卡住：这次请求失败，
    /// 照网络错误重试，用完重试之后任务以上传失败上报，不会一直占着槽位。
    #[arg(long, env = "SFLY_UPLOAD_IDLE_TIMEOUT", default_value_t = sfly_agent::artifacts::DEFAULT_IDLE_TIMEOUT.as_secs(), hide = true)]
    upload_idle_timeout: u64,
    /// 不自动更新：版本与控制面不一致时只连接、不接新任务，Agents 页提示需要手动升级。
    /// 环境变量和 `agent.env` 接受 1/0、true/false、yes/no（大小写不敏感）。
    #[arg(long, env = "SFLY_NO_AUTO_UPDATE", value_parser = clap::builder::BoolishValueParser::new())]
    no_auto_update: bool,
    /// 只在测试中使用：覆盖上报给控制面的 Agent 版本号，让同一个二进制扮演不同版本。只影响上报的版本
    /// （新版本的试用按二进制的 sha256 判断）；execve（自更新或回滚）时不传下去（命令行参数和环境变量都去掉）。
    #[arg(long, env = "SFLY_VERSION_OVERRIDE", hide = true)]
    version_override: Option<String>,
    /// 只在测试中使用：监听目录时队列里最多有多少个还没发出的事件（超过时重新给快照），改小来模拟调用方读得太慢。
    #[arg(long, env = "SFLY_WATCH_QUEUE_EVENTS", default_value_t = sfly_agent::capabilities::file_watch::DEFAULT_QUEUE_EVENTS, hide = true)]
    watch_queue_events: usize,
    /// 只在测试中使用：模拟修改系统时间。Agent 每次读 Agent 时间时都加上这个文件里写的偏移量
    /// （十进制整数，毫秒，可以为负）；文件可以在运行中修改，立即生效。
    #[arg(long, env = "SFLY_AGENT_TIME_OFFSET_FILE", hide = true)]
    agent_time_offset_file: Option<PathBuf>,
}

/// 把 `agent.env` 里的配置转成命令行参数，放在真正的命令行参数之前（`args_override_self`：后出现的生效），
/// 环境变量里已经有的键跳过：优先级为命令行参数 > 环境变量 > `agent.env`。
/// 不带值的开关（如 `--no-auto-update`）在 `agent.env` 里的值与环境变量的写法相同：1/0、true/false、yes/no
/// （以及 y/n、t/f、on/off，大小写不敏感）；为真时注入这个开关，其他值报错。
fn env_file_args(
    entries: Vec<(String, String)>,
    file: &std::path::Path,
) -> anyhow::Result<Vec<OsString>> {
    let command = Args::command();
    let mut args = Vec::new();
    for (key, value) in entries {
        if std::env::var_os(&key).is_some_and(|v| !v.is_empty()) {
            continue;
        }
        let Some(arg) = command
            .get_arguments()
            .find(|a| a.get_env() == Some(OsStr::new(&key)))
        else {
            if !home::CLI_ONLY_KEYS.contains(&key.as_str()) {
                eprintln!("ignored unknown key {key} in {}", file.display());
            }
            continue;
        };
        let long = arg.get_long().expect("env-backed args have a long flag");
        if arg.get_action().takes_values() {
            args.push(OsString::from(format!("--{long}={value}")));
        } else {
            match home::boolish(&value) {
                Some(true) => args.push(OsString::from(format!("--{long}"))),
                Some(false) => {}
                None => anyhow::bail!(
                    "invalid value '{value}' for {key} in {}: use 1/0, true/false or yes/no",
                    file.display()
                ),
            }
        }
    }
    Ok(args)
}

/// 只看版本或帮助的调用（安装脚本、自更新的试运行、用户手动查看）：不是一次启动，不参与新版本的试用。
fn info_only() -> bool {
    std::env::args_os()
        .skip(1)
        .any(|a| matches!(a.to_str(), Some("--version" | "-V" | "--help" | "-h")))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // 刚自更新上来的新版本：在读取配置、解析参数等任何可能失败的步骤之前计一次尝试，连续失败时回滚（ADR 0014）。
    let exe = update::current_exe();
    let trial = if info_only() {
        Trial::off()
    } else {
        Trial::start(exe.clone())
    };
    let sfly_home = home::resolve();
    let mut argv = std::env::args_os();
    let program = argv.next();
    let from_file = match &sfly_home {
        Some(dir) => env_file_args(home::read_env_file(dir)?, &dir.join(home::ENV_FILE))?,
        None => Vec::new(),
    };
    let args = Args::parse_from(program.into_iter().chain(from_file).chain(argv));
    let under_home = |name: &str| {
        sfly_home.as_ref().map(|dir| dir.join(name)).context(
            "cannot locate SFLY_HOME: set SFLY_HOME or HOME, or pass --venv, --work-dir, --procs-dir and --uv",
        )
    };
    let venv = match args.venv {
        Some(venv) => venv,
        None => under_home("venv")?,
    };
    let work_dir = match args.work_dir {
        Some(work_dir) => work_dir,
        None => under_home("work")?,
    };
    let procs_dir = match args.procs_dir {
        Some(procs_dir) => procs_dir,
        None => under_home("procs")?,
    };
    let (uv, manage_uv) = match args.uv {
        Some(uv) => (uv, false),
        None => (under_home("bin/uv")?, true),
    };
    let config = Config {
        server: args.server,
        name: args.name,
        token: args.token,
        rejected_retry_min: Duration::from_millis(args.rejected_retry_min_ms.max(1)),
        rejected_retry_max: Duration::from_millis(
            args.rejected_retry_max_ms
                .max(args.rejected_retry_min_ms)
                .max(1),
        ),
        rejected_retry_jitter: args.rejected_retry_jitter,
        slots: args.slots,
        venv,
        work_dir,
        procs_dir,
        task_dir_retention: args.task_dir_retention,
        task_dir_sweep_interval: Duration::from_secs(args.task_dir_sweep_interval.max(1)),
        mirrors: environment::LocalMirrors {
            pypi: args.index_url,
            github_release: args.github_release_mirror,
            python_install: args.python_install_mirror,
        },
        user_agent: args
            .user_agent
            .unwrap_or_else(environment::default_user_agent),
        uv,
        manage_uv,
        local_socket: args.local_socket,
        terminate_grace: Duration::from_secs(args.terminate_grace),
        python: args.python,
        telemetry_queue_bytes: args.log_queue_bytes,
        metric_queue_points: args.metric_queue_points,
        log_forward_rate: args.log_forward_rate,
        stable_connection: Duration::from_millis(args.stable_connection_ms),
        link: link_from(
            args.keepalive_interval_ms,
            args.keepalive_timeout_ms,
            args.connect_timeout_ms,
        ),
        update_read_timeout: Duration::from_secs(args.update_read_timeout),
        // 0 秒会让每次上传一开始就算卡住、每次都失败：至少 1 秒（和 rejected_retry_* 一样）。
        upload_idle_timeout: Duration::from_secs(args.upload_idle_timeout.max(1)),
        version: args
            .version_override
            .unwrap_or_else(|| AGENT_VERSION.to_string()),
        agent_time_offset_file: args.agent_time_offset_file,
        self_update: SelfUpdate {
            enabled: !args.no_auto_update,
            exe,
            home: sfly_home.clone(),
        },
        trial: std::sync::Arc::new(trial),
        listen_port: args.listen_port,
        public_address: args.public_address,
        watch_queue_events: args.watch_queue_events,
    };

    let terminate_grace = config.terminate_grace;
    let mut shutdown = ShutdownSignals::listen()?;
    let result = tokio::select! {
        result = run(config) => result,
        () = shutdown.recv() => Ok(()),
    };
    // 执行器自成进程组，收不到发给 Agent 的 SIGTERM / Ctrl-C：和取消一样终止它们再退出，
    // 不留孤儿执行器（#113）。控制面那边这些任务按 agent_lost 处理。宽限期内再收到一次
    // SIGTERM / Ctrl-C 时不再等，直接强制杀掉。
    sfly_agent::process_tree::terminate_all(terminate_grace, shutdown.recv()).await;
    if let Err(error) = &result {
        // 试用中的新版本环境准备失败：systemd 会重启它，连续失败后回滚（ADR 0014）。
        if let Some(failure) = error.downcast_ref::<TrialFailed>() {
            eprintln!("{failure}");
            std::process::exit(update::trial::TRIAL_FAILURE_EXIT_CODE);
        }
        // 环境准备失败：打印完整报告，以固定退出码退出（systemd 不再重启，ADR 0012）。
        if let Some(failure) = error.downcast_ref::<EnvironmentError>() {
            eprintln!("{failure}");
            std::process::exit(environment::EXIT_CODE);
        }
    }
    result
}

/// 要求 Agent 退出的信号：Ctrl-C（SIGINT），Unix 上还有 SIGTERM（`systemctl stop`、`kill`）。
///
/// 启动时就开始监听并一直持有：第一次信号之后、第二次 [`ShutdownSignals::recv`] 之前到达的信号也不会丢。
struct ShutdownSignals {
    #[cfg(unix)]
    interrupt: tokio::signal::unix::Signal,
    #[cfg(unix)]
    terminate: tokio::signal::unix::Signal,
}

impl ShutdownSignals {
    fn listen() -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            Ok(Self {
                interrupt: signal(SignalKind::interrupt())?,
                terminate: signal(SignalKind::terminate())?,
            })
        }
        #[cfg(not(unix))]
        Ok(Self {})
    }

    /// 等到下一次退出信号。
    async fn recv(&mut self) {
        #[cfg(unix)]
        tokio::select! {
            _ = self.interrupt.recv() => {}
            _ = self.terminate.recv() => {}
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// 三个只给测试用的时间参数换成 [`sfly_agent::Link`]；取值不会是零。
fn link_from(
    keepalive_interval_ms: u64,
    keepalive_timeout_ms: u64,
    connect_timeout_ms: u64,
) -> sfly_agent::Link {
    sfly_agent::Link {
        keepalive_interval: Duration::from_millis(keepalive_interval_ms.max(1)),
        keepalive_timeout: Duration::from_millis(keepalive_timeout_ms.max(1)),
        connect_timeout: Duration::from_millis(connect_timeout_ms.max(1)),
        ..sfly_agent::Link::default()
    }
}

/// `--metric-queue-points` / `SFLY_METRIC_QUEUE_POINTS` 的取值：至少要排一个点（`0` 等于断开期间什么都不留），
/// 至多 [`MAX_METRIC_QUEUE_POINTS`]（再多就是拿内存换队列了，见那个常量的注释，#1227）。
fn metric_queue_points(value: &str) -> Result<usize, String> {
    let points: usize = value
        .trim()
        .parse()
        .map_err(|_| format!("{value:?} 不是整数"))?;
    if !(1..=MAX_METRIC_QUEUE_POINTS).contains(&points) {
        return Err(format!(
            "要在 1..={MAX_METRIC_QUEUE_POINTS} 之间，{value:?} 不在里面"
        ));
    }
    Ok(points)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_link_values_are_raised() {
        let link = link_from(0, 0, 0);
        assert_eq!(link.keepalive_interval, Duration::from_millis(1));
        assert_eq!(link.keepalive_timeout, Duration::from_millis(1));
        assert_eq!(link.connect_timeout, Duration::from_millis(1));
        assert_eq!(
            link.max_message_bytes,
            sfly_agent::Link::default().max_message_bytes
        );
    }

    #[test]
    fn the_defaults_become_the_default_link() {
        let default = sfly_agent::Link::default();
        let link = link_from(
            default.keepalive_interval.as_millis() as u64,
            default.keepalive_timeout.as_millis() as u64,
            default.connect_timeout.as_millis() as u64,
        );
        assert_eq!(link.keepalive_interval, default.keepalive_interval);
        assert_eq!(link.keepalive_timeout, default.keepalive_timeout);
        assert_eq!(link.connect_timeout, default.connect_timeout);
    }

    fn metric_queue_points(value: &str) -> Result<usize, clap::Error> {
        Args::try_parse_from([
            "sfly-agent",
            "--name",
            "probe",
            "--metric-queue-points",
            value,
        ])
        .map(|args| args.metric_queue_points)
    }

    /// 这个值不校验的话，两个极端都能把 Agent 弄坏：`0` 让每个点排进去就丢，断开期间什么都没留下；
    /// 写到 `usize::MAX` 则是一次断开就把内存吃光（#1227）。
    #[test]
    fn the_metric_queue_only_takes_a_sensible_range() {
        assert_eq!(metric_queue_points("1").unwrap(), 1);
        assert_eq!(
            metric_queue_points(&MAX_METRIC_QUEUE_POINTS.to_string()).unwrap(),
            MAX_METRIC_QUEUE_POINTS
        );

        let zero = metric_queue_points("0").unwrap_err();
        assert_eq!(zero.kind(), clap::error::ErrorKind::ValueValidation);
        assert!(zero.to_string().contains("1..="), "至少要说出下限：{zero}");

        let too_large = (MAX_METRIC_QUEUE_POINTS as u64 + 1).to_string();
        let error = metric_queue_points(&too_large).unwrap_err();
        assert_eq!(error.kind(), clap::error::ErrorKind::ValueValidation);
        assert!(
            error
                .to_string()
                .contains(&MAX_METRIC_QUEUE_POINTS.to_string()),
            "至少要说出上限：{error}"
        );
    }
}
