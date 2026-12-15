//! sfly Agent：主动连接控制面的 Agent 网关（gRPC 双向流），在共享 venv 中执行任务。
//!
//! - [`connect`] 完成一次 Hello → Welcome 握手；
//! - [`run`] 是 Agent 主循环：连接、接收任务、上报结果，断线后自动重连。
//!
//! 任务需要的节点包版本没有安装时，先下载并安装（[`install`]）；安装与启动新任务互斥。
//! `sfly dev` 通过本地 socket（[`socket`]）让 Agent 加载开发版本 `包名@dev`（[`dev`]）。
//!
//! 其它 Agent 连接本机的端口和 Agent 能力见 [`peer`]、[`capabilities`]（ADR 0019）；节点经本地 socket 调用 Agent 能力
//! 见 [`calls`]。
//!
//! 标准输出是事件流（每行一个 JSON，例如 `{"event":"welcome","name":"..."}`），日志写到标准错误。

// 产品代码可以 sleep（重连退避、轮询）；clippy.toml 里禁 sleep 是给测试 crate 的（#432）。
#![allow(clippy::disallowed_methods)]

pub mod artifacts;
pub mod calls;
pub mod capabilities;
pub mod clock;
pub mod dev;
pub mod environment;
pub mod executor;
mod handshake;
pub mod home;
pub mod host;
pub mod install;
mod ledger;
pub mod logs;
mod main_loop;
pub mod metrics;
pub mod oversize;
pub mod peer;
pub mod peer_auth;
pub mod process_tree;
mod readiness;
pub mod retention;
mod runtime;
pub mod sdk;
pub mod secret;
mod serve;
mod socket;
pub mod subprocess;
pub mod time_jump;
pub mod update;
pub mod venv;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// 由 `proto/sfly/agent/v1/agent.proto` 生成（见 build.rs）。
pub mod proto {
    tonic::include_proto!("sfly.agent.v1");
}
// 带凭据的消息（`AssignTask`、`Hello`）的 `Debug`：凭据的位置写 `<redacted>`。
mod proto_debug;

pub use handshake::{Connection, HelloContent, connect};
pub use main_loop::run;
pub use oversize::Recent;

/// Agent 程序版本（默认随 Hello 上报，见 [`Config::version`]）。
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 默认并发槽位数。
pub const DEFAULT_SLOTS: u32 = 4;

/// 终止任务时从优雅终止到强制杀掉进程树的默认宽限期（docs/SEMANTICS.md §3.4）。
pub const DEFAULT_TERMINATE_GRACE: Duration = Duration::from_secs(10);

/// 重连等待：从 MIN 开始翻倍，最多 MAX；连得稳（撑过 [`STABLE_CONNECTION`]）之后才重置，握手成功不重置。
/// 每次实际等的是当下名义值的一半到全部（`main_loop` 的 `Backoff`）：抖动只改这一次等多久、翻倍仍按名义值算，
/// 同时断线的一批 Agent 不会一起撞上控制面握手前的名额（#1132），MAX 仍是真实上限。
const RECONNECT_MIN: Duration = Duration::from_millis(500);
const RECONNECT_MAX: Duration = Duration::from_secs(10);
/// 连上之后至少撑过这么久才算连得稳：重连的等待只在连得稳之后才回到 [`RECONNECT_MIN`]。握手一成功就重置的话，
/// 握手成功、马上又被断开（比如重发的结果超过控制面一条消息的上限，每次都被拒）的 Agent 会每半秒重连一次，
/// 控制面每次都要为它走一遍握手、续约（#723）。
pub const STABLE_CONNECTION: Duration = Duration::from_secs(30);

/// 控制面明确拒绝了这条连接（凭据无效或被吊销、名字和凭据不一致、Agent 被停用……）之后的重试等待：从 MIN 开始翻倍，
/// 最多 MAX，连上一次就重置（[`Config::rejected_retry_min`]、[`Config::rejected_retry_max`] 默认取这两个值，测试里改短）。
/// 比普通的重连慢得多：被拒绝不是网络问题，要管理员在控制面改好才会变，快速重试只会刷屏、白白占用控制面。
pub const REJECTED_RETRY_MIN: Duration = Duration::from_secs(30);
pub const REJECTED_RETRY_MAX: Duration = Duration::from_secs(300);

/// Welcome 没有给出心跳间隔时的默认值（控制面默认租约 30 秒的三分之一）。
pub const DEFAULT_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

/// 连接控制面的方式：HTTP/2 保活的间隔和超时、建连超时、收一条消息的大小上限。
#[derive(Debug, Clone)]
pub struct Link {
    pub keepalive_interval: Duration,
    pub keepalive_timeout: Duration,
    pub connect_timeout: Duration,
    pub max_message_bytes: usize,
}

impl Default for Link {
    fn default() -> Self {
        Self {
            keepalive_interval: Duration::from_secs(5),
            keepalive_timeout: Duration::from_secs(10),
            connect_timeout: Duration::from_secs(10),
            max_message_bytes: handshake::MAX_SERVER_MESSAGE_BYTES,
        }
    }
}

/// Agent 配置。
///
/// `Debug` 是手写的（见下）：控制面地址（`server`）可以带用户名和密码，被 `{:?}` 打印时换成掩码（#733）；
/// 凭据 `token` 本来就是 [`secret::Secret`]，镜像地址的 `Debug` 在 [`environment::LocalMirrors`] 里处理。
#[derive(Clone)]
pub struct Config {
    /// 控制面 Agent 网关地址，例如 `http://127.0.0.1:50051`。
    pub server: String,
    /// Agent 名称，在项目内唯一（项目由凭据决定）。
    pub name: String,
    /// Agent 凭据（`sfly_agt_` 开头，按台签发，管理员在控制台或命令行签发）；过渡期里也可以是共享注册令牌或没有。
    /// 用 [`secret::Secret`] 包着：配置被 `{:?}` 打印时不会把它写出去。
    pub token: Option<secret::Secret>,
    /// 被控制面拒绝之后的重试等待的起点和封顶（[`REJECTED_RETRY_MIN`]、[`REJECTED_RETRY_MAX`]），
    /// 以及加不加抖动（默认加：每次等待取算出来的时长的一半到全部）。
    pub rejected_retry_min: Duration,
    pub rejected_retry_max: Duration,
    pub rejected_retry_jitter: bool,
    /// 并发槽位数（随 Hello 上报，控制面按它限制派发）。
    pub slots: u32,
    /// 共享 venv 路径。
    pub venv: PathBuf,
    /// 任务工作目录的根目录。
    pub work_dir: PathBuf,
    /// 后台进程目录的根目录：每次运行一个子目录 `<procs_dir>/<运行 ID>/`，通过 `SFLY_PROCS` 交给执行器，
    /// 和任务目录按同一个保留期清理（[`retention::Tracker::sweep_procs`]）。
    pub procs_dir: PathBuf,
    /// 任务目录在结果被 Ack 后保留多久（0 表示立即删除，[`retention`]）。
    pub task_dir_retention: Duration,
    /// 两次扫描工作目录、删除过期任务目录的间隔（[`retention::SWEEP_INTERVAL`]，测试里改短）。
    pub task_dir_sweep_interval: Duration,
    /// 本机对镜像的覆盖，优先于控制面下发的镜像（[`environment::Mirrors`]）；
    /// 都没有时使用 uv 自己的配置。
    pub mirrors: environment::LocalMirrors,
    /// 下载 uv 安装脚本、运行安装脚本时 curl、wget 带的 User-Agent（[`environment::default_user_agent`]）。
    pub user_agent: String,
    /// uv 可执行文件。
    pub uv: PathBuf,
    /// uv 由 Agent 管理（没有指定 `--uv`，`uv` 是 `SFLY_HOME/bin/uv`）：不存在时从镜像安装（[`environment`]）。
    pub manage_uv: bool,
    /// 本地 socket（[`socket`]）：`sfly dev` 加载开发版本、节点调用 Agent 能力都经过它；未设置时为 `<work_dir>/agent.sock`。
    /// 命令行参数沿用最早的名字 `--dev-socket`（`SFLY_DEV_SOCKET`，SDK 的 `sfly dev` 也按这个名字找）。
    pub local_socket: Option<PathBuf>,
    /// 超时和取消时从优雅终止到强制杀掉进程树的宽限期。
    pub terminate_grace: Duration,
    /// 共享 venv 不存在时，`uv venv --python` 用的解释器（版本号或路径）；
    /// 未设置时为 [`environment::PYTHON_VERSION`]。
    pub python: Option<String>,
    /// 与控制面断开期间最多排队多少字节的日志；超出后丢弃新的日志批次（控制面看到序号缺口）。
    pub telemetry_queue_bytes: usize,
    /// 与控制面断开期间最多排队多少个指标点（所有任务合计）；超出后丢弃最早的点，恢复后上报丢弃计数。
    pub metric_queue_points: usize,
    /// 只在测试中使用：转发器每秒最多处理多少字节的标准输出 / 标准错误 / 事件管道内容（0 = 不限制，[`logs::Pump::start`]）。
    pub log_forward_rate: u64,
    /// 连上之后撑过这么久才算连得稳、重连的等待才回到最短（默认 [`STABLE_CONNECTION`]，测试里改短）。
    pub stable_connection: Duration,
    /// 连接控制面的方式（[`Link`]）。
    pub link: Link,
    /// 自更新下载新二进制时每次读取的超时（[`update::DEFAULT_READ_TIMEOUT`]）。
    pub update_read_timeout: Duration,
    /// 上传一个产物的请求没有进展多久算卡住（[`artifacts::DEFAULT_IDLE_TIMEOUT`]）。
    pub upload_idle_timeout: Duration,
    /// 随 Hello 上报的 Agent 版本：默认 [`AGENT_VERSION`]，测试用隐藏参数 `--version-override` 覆盖，
    /// 让同一个二进制扮演新旧两个版本。与控制面版本比较、选择 SDK 运行时都用它。
    pub version: String,
    /// 只在测试中使用：Agent 时间偏移文件（隐藏参数 `--agent-time-offset-file`，[`clock::use_offset_file`]）。
    pub agent_time_offset_file: Option<PathBuf>,
    /// 能否自更新（ADR 0014，[`update`]）。
    pub self_update: update::SelfUpdate,
    /// 本进程是不是试用中的新版本（[`update::trial`]）：main 在启动最早期创建。
    pub trial: Arc<update::Trial>,
    /// 供其它 Agent 连接的端口（[`peer`]）；0 由系统分配。
    pub listen_port: u16,
    /// 安装时显式配置的对外地址（[`peer::parse_public_address`]）；没有配置时控制面用连接来源地址。
    pub public_address: Option<String>,
    /// 监听目录时队列里最多有多少个还没发出的事件，超过时重新给快照
    /// （[`capabilities::file_watch::DEFAULT_QUEUE_EVENTS`]；测试用隐藏参数 `--watch-queue-events` 改小，模拟调用方读得太慢）。
    pub watch_queue_events: usize,
}

/// 每个字段都列出来、不用 `..`：加了字段这里编译不过，不会悄悄漏掉一个带凭据的字段。
impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Config {
            server,
            name,
            token,
            rejected_retry_min,
            rejected_retry_max,
            rejected_retry_jitter,
            slots,
            venv,
            work_dir,
            procs_dir,
            task_dir_retention,
            task_dir_sweep_interval,
            mirrors,
            user_agent,
            uv,
            manage_uv,
            local_socket,
            terminate_grace,
            python,
            telemetry_queue_bytes,
            metric_queue_points,
            log_forward_rate,
            stable_connection,
            link,
            update_read_timeout,
            upload_idle_timeout,
            version,
            agent_time_offset_file,
            self_update,
            trial,
            listen_port,
            public_address,
            watch_queue_events,
        } = self;
        f.debug_struct("Config")
            .field("server", &secret::Masked(server))
            .field("name", name)
            .field("token", token)
            .field("rejected_retry_min", rejected_retry_min)
            .field("rejected_retry_max", rejected_retry_max)
            .field("rejected_retry_jitter", rejected_retry_jitter)
            .field("slots", slots)
            .field("venv", venv)
            .field("work_dir", work_dir)
            .field("procs_dir", procs_dir)
            .field("task_dir_retention", task_dir_retention)
            .field("task_dir_sweep_interval", task_dir_sweep_interval)
            .field("mirrors", mirrors)
            .field("user_agent", user_agent)
            .field("uv", uv)
            .field("manage_uv", manage_uv)
            .field("local_socket", local_socket)
            .field("terminate_grace", terminate_grace)
            .field("python", python)
            .field("telemetry_queue_bytes", telemetry_queue_bytes)
            .field("metric_queue_points", metric_queue_points)
            .field("log_forward_rate", log_forward_rate)
            .field("stable_connection", stable_connection)
            .field("link", link)
            .field("update_read_timeout", update_read_timeout)
            .field("upload_idle_timeout", upload_idle_timeout)
            .field("version", version)
            .field("agent_time_offset_file", agent_time_offset_file)
            .field("self_update", self_update)
            .field("trial", trial)
            .field("listen_port", listen_port)
            .field("public_address", public_address)
            .field("watch_queue_events", watch_queue_events)
            .finish()
    }
}

impl Config {
    pub fn new(server: impl Into<String>, name: impl Into<String>) -> Self {
        let server = server.into();
        // 控制面地址可以带用户名和密码：从这一刻起写进日志的文字里它的原文按值换成掩码（[`secret::register_address`]，#757）。
        secret::register_address(&server);
        Self {
            server,
            name: name.into(),
            token: None,
            rejected_retry_min: REJECTED_RETRY_MIN,
            rejected_retry_max: REJECTED_RETRY_MAX,
            rejected_retry_jitter: true,
            slots: DEFAULT_SLOTS,
            venv: PathBuf::from("venv"),
            work_dir: PathBuf::from("work"),
            procs_dir: PathBuf::from("procs"),
            task_dir_retention: retention::DEFAULT_RETENTION,
            task_dir_sweep_interval: retention::SWEEP_INTERVAL,
            mirrors: environment::LocalMirrors::default(),
            user_agent: environment::default_user_agent(),
            uv: PathBuf::from("uv"),
            manage_uv: false,
            local_socket: None,
            terminate_grace: DEFAULT_TERMINATE_GRACE,
            python: None,
            telemetry_queue_bytes: logs::DEFAULT_TELEMETRY_QUEUE_BYTES,
            metric_queue_points: metrics::DEFAULT_METRIC_QUEUE_POINTS,
            log_forward_rate: 0,
            stable_connection: STABLE_CONNECTION,
            link: Link::default(),
            update_read_timeout: update::DEFAULT_READ_TIMEOUT,
            upload_idle_timeout: artifacts::DEFAULT_IDLE_TIMEOUT,
            version: AGENT_VERSION.to_string(),
            agent_time_offset_file: None,
            self_update: update::SelfUpdate::detect(true, None),
            trial: Arc::new(update::Trial::off()),
            listen_port: peer::DEFAULT_LISTEN_PORT,
            public_address: None,
            watch_queue_events: capabilities::file_watch::DEFAULT_QUEUE_EVENTS,
        }
    }
}

impl Config {
    /// 把配置里可能带用户名和密码的地址（控制面地址和本机覆盖的三个镜像）登记给打码（[`secret::register_address`]）。
    /// 字段是公开的、构造之后还会改，所以连接和运行之前再登记一遍（同一个地址只占一项）。
    pub fn register_known_addresses(&self) {
        secret::register_address(&self.server);
        let environment::LocalMirrors {
            pypi,
            github_release,
            python_install,
        } = &self.mirrors;
        for address in [pypi, github_release, python_install].into_iter().flatten() {
            secret::register_address(address);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 配置被 `{:?}` 打印时（#733）：控制面地址、镜像地址里的用户名和密码是掩码，Agent 凭据是 `<redacted>`。
    #[test]
    fn config_debug_masks_addresses_and_hides_the_credential() {
        let mut config = Config::new("http://srvuser:srvpass-9@cp.example:50051", "agent-x");
        config.token = Some(secret::Secret::from("sfly_agt_0123456789abcdef"));
        config.mirrors = environment::LocalMirrors {
            pypi: Some("https://idxuser:idxpass-7a2d@pypi.example/simple".into()),
            github_release: Some("https://ghuser:ghpass-1c3e@gh.example/github-release".into()),
            python_install: Some("https://pyuser:pypass-5c4f@py.example/".into()),
        };
        for shown in [format!("{config:?}"), format!("{config:#?}")] {
            for secret in [
                "srvuser",
                "srvpass-9",
                "sfly_agt_",
                "idxuser",
                "idxpass-7a2d",
                "ghuser",
                "ghpass-1c3e",
                "pyuser",
                "pypass-5c4f",
            ] {
                assert!(!shown.contains(secret), "{secret}：{shown}");
            }
            assert!(shown.contains("http://***@cp.example:50051"), "{shown}");
            assert!(shown.contains("https://***@pypi.example/simple"), "{shown}");
            assert!(shown.contains("agent-x"), "{shown}");
        }
    }

    /// 凭据里有文字规则认不出的字符（`"`、空格、反引号、`<`、`>`、`\`）时（#757）：`Config::new` 登记了控制面地址，
    /// `register_known_addresses` 登记了本机覆盖的三个镜像（这些字段构造之后才赋值）：`{:?}` 里没有用户名和密码。
    #[test]
    fn config_debug_masks_addresses_whose_credentials_have_awkward_characters() {
        let mut config = Config::new(
            "http://cfguser1:Hd1\"xq Tl1yz@cfg1.example:50051",
            "agent-x",
        );
        // 控制面地址在 `Config::new` 里就登记了（镜像是构造之后才赋值的，下面再登记）。
        let at_construction = format!("{config:?}");
        for secret in ["cfguser1", "Hd1", "Tl1yz"] {
            assert!(
                !at_construction.contains(secret),
                "{secret}：{at_construction}"
            );
        }
        config.mirrors = environment::LocalMirrors {
            pypi: Some("https://cfguser2:Hd2`xq<Tl2yz>@cfg2.example/simple".into()),
            github_release: Some("https://cfguser3:Hd3 xq\"Tl3yz@cfg3.example/gh".into()),
            // 读法不一致：`\` 在用户名位置，整个地址不写出来。
            python_install: Some(r"https://CFG4\cfguser4:Hd4xqTl4yz@cfg4.example/py/".into()),
        };
        config.register_known_addresses();
        for shown in [format!("{config:?}"), format!("{config:#?}")] {
            for secret in [
                "cfguser1",
                "Hd1",
                "Tl1yz",
                "cfguser2",
                "Hd2",
                "Tl2yz",
                "cfguser3",
                "Hd3",
                "Tl3yz",
                "cfguser4",
                "CFG4",
                "Hd4xqTl4yz",
            ] {
                assert!(!shown.contains(secret), "{secret}：{shown}");
            }
            assert!(shown.contains("http://***@cfg1.example:50051"), "{shown}");
            assert!(shown.contains("https://***@cfg2.example/simple"), "{shown}");
            assert!(shown.contains("https://***@cfg3.example/gh"), "{shown}");
        }
    }
}
