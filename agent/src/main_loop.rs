//! Agent 主循环（[`run`]）：连接、准备环境，断线和被拒绝之后等多久再连。

use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use tokio::sync::{Mutex, RwLock, mpsc};

use crate::dev::DevRegistry;
use crate::environment::{Mirrors, Setup};
use crate::handshake::{HelloContent, connect};
use crate::install::Installer;
use crate::ledger::Ledger;
use crate::proto::TaskAction;
use crate::runtime::{Inventory, Runtime, emit};
use crate::serve::{Channels, serve};
use crate::venv::{Installed, SharedVenv};
use crate::{
    Config, RECONNECT_MAX, RECONNECT_MIN, artifacts, calls, capabilities, clock, environment, logs,
    oversize, peer, retention, socket, update,
};

/// 控制面在 Welcome 里放弃了一个任务：交给台账处理。等 Ack 的结果被直接删掉之后不会再走 Ack / Nack / finish，
/// 遥测缓冲的清理只能在这里通知。
pub(crate) fn abandon_task(
    ledger: &Ledger,
    telemetry: &logs::Telemetry,
    task_id: &str,
    attempt: u32,
) {
    if ledger.abandon(task_id, attempt) {
        telemetry.task_ended(task_id, attempt);
    }
}

/// Agent 主循环：连接控制面并执行任务；连接失败或断开后按退避时间自动重连。
/// 只有不可恢复的错误（例如环境准备失败 [`environment::EnvironmentError`]）才会返回。控制面拒绝这台 Agent 的连接
/// （凭据无效或被吊销、名字和凭据不一致、被停用……）**不退出**：按 [`REJECTED_RETRY_MIN`](crate::REJECTED_RETRY_MIN) 起的退避重试，管理员在
/// 控制面改好之后它自己连上（[`Rejections`]）。
///
/// 任务结果在收到控制面的 Ack 之前一直保留，每次重新连接后再次上报（控制面按 task_id + attempt 幂等处理）。
pub async fn run(config: Config) -> anyhow::Result<()> {
    config.register_known_addresses();
    if let Some(file) = &config.agent_time_offset_file {
        clock::use_offset_file(file.clone());
    }
    let http = reqwest::Client::new();
    let uv_marker = config
        .manage_uv
        .then(|| {
            config
                .uv
                .parent()
                .map(|dir| dir.join(environment::UV_UPDATE_MARKER))
        })
        .flatten();
    let updater = update::Updater::new(
        config.self_update.clone(),
        config.version.clone(),
        uv_marker,
        update::download_client(config.update_read_timeout)?,
    );
    std::fs::create_dir_all(&config.work_dir)
        .with_context(|| format!("create work dir {}", config.work_dir.display()))?;
    let work_dir = std::fs::canonicalize(&config.work_dir)?;
    std::fs::create_dir_all(&config.procs_dir)
        .with_context(|| format!("create procs dir {}", config.procs_dir.display()))?;
    let procs_dir = std::fs::canonicalize(&config.procs_dir)?;
    let venv =
        std::fs::canonicalize(&config.venv).or_else(|_| std::path::absolute(&config.venv))?;

    // 主机快照的采集线程（#287）：整个进程一个，连上时开始、断开时停止（`crate::host`）。
    let mut host_snapshots = crate::host::Host::spawn(work_dir.clone(), venv.clone());

    let scratch = work_dir.join(".install");
    let local_socket = config
        .local_socket
        .clone()
        .unwrap_or_else(|| work_dir.join("agent.sock"));
    let host = capabilities::Host {
        name: config.name.clone(),
        version: config.version.clone(),
        terminate_grace: config.terminate_grace,
        watch_queue_events: config.watch_queue_events,
        trust: Arc::default(),
    };
    let (installs_tx, mut installs_rx) = mpsc::unbounded_channel();
    let (telemetry_tx, mut telemetry_rx) =
        logs::telemetry(config.telemetry_queue_bytes, config.metric_queue_points);
    let runtime = Arc::new(Runtime {
        host: host.clone(),
        dev: DevRegistry::new(work_dir.join(".dev")),
        inventory: Inventory {
            venv: SharedVenv::new(venv.clone()),
            installed: Mutex::new(Installed::default()),
        },
        installer: Installer {
            venv: SharedVenv::new(venv),
            scratch: scratch.clone(),
            index_url: std::sync::Mutex::new(config.mirrors.pypi.clone()),
            package_index: std::sync::Mutex::new(None),
            uv: config.uv.clone(),
            http: http.clone(),
            token: config.token.clone(),
        },
        work_dir: work_dir.clone(),
        procs_dir,
        retention: config.task_dir_retention,
        dirs: retention::Tracker::new(),
        log_forward_rate: config.log_forward_rate,
        gate: RwLock::new(()),
        installs: installs_tx,
        telemetry: telemetry_tx,
        ledger: Ledger::default(),
        uploader: artifacts::Uploader {
            http: http.clone(),
            token: config.token.clone(),
            idle_timeout: config.upload_idle_timeout,
        },
        http,
        uv: config.uv.clone(),
        scratch,
        agent_socket: std::path::absolute(&local_socket).unwrap_or_else(|_| local_socket.clone()),
        peers: calls::Peers::default(),
        readiness: crate::readiness::Readiness::new(),
    });
    // 本地 socket 不可用时照常运行，只是不能用 sfly dev，节点也调用不了 Agent 能力（调用时报连不上本机 Agent）。
    match socket::serve(&local_socket, runtime.clone()) {
        Ok(_) => eprintln!("sfly dev socket: {}", local_socket.display()),
        Err(error) => eprintln!("sfly dev and agent capabilities are unavailable: {error:#}"),
    }
    // 端口监听不了时照常运行，只是能力不能被其它 Agent 调用（原因随 Hello 上报）。
    let endpoint = peer::serve(config.listen_port, config.public_address.clone(), host).await;
    let mut backoff = Backoff::new(RECONNECT_MIN, RECONNECT_MAX);
    let mut rejections = Rejections::new(
        config.rejected_retry_min,
        config.rejected_retry_max,
        config.rejected_retry_jitter,
    );
    // 启动时扫描一次工作目录，之后每隔 task_dir_sweep_interval 一次（断线重连期间也照常进行）。
    let mut sweep = Sweep {
        next: tokio::time::Instant::now(),
        interval: config.task_dir_sweep_interval,
    };
    if let Some(from) = std::env::var_os(update::UPDATED_FROM_ENV) {
        eprintln!(
            "Agent 已从 {} 自更新到 {}",
            from.to_string_lossy(),
            config.version
        );
    }
    if let Some(bad) = std::env::var_os(update::ROLLED_BACK_FROM_ENV) {
        eprintln!(
            "Agent 已从坏版本 {} 回滚到 {}",
            bad.to_string_lossy(),
            config.version
        );
    }

    loop {
        // 断线期间的安装状态已经过时：重新连接时 Hello 带上最新的已安装列表。
        while installs_rx.try_recv().is_ok() {}
        if sweep.due() {
            runtime.sweep();
        }
        // 这一条连接上发出的消息：这条连接被网关以「消息超过上限」断开时，靠它说出是哪一条（#745）。
        let recent = oversize::Recent::default();
        let installed_packages = runtime.inventory.refresh().await;
        let hello = HelloContent {
            installed_packages,
            // 开发包清单不在 Hello 里了（#1215）：它挂在握手那条最小的上限（1 MiB）上，元信息却可以是几十到几百 KiB。
            // 现在由 Welcome 要求后在连接上单独发 DevPackages（serve.rs），Hello 的字段只为旧 Agent 保留。
            dev_packages: Vec::new(),
            // 手上的任务：正在执行的，加上已经结束、结果还没收到 Ack 的（断线期间结束的也算）。
            // 清点已安装的包可能很慢，期间结束的任务也要算上（#132）：任务的清点排在它之后。
            running_tasks: runtime.ledger.hello(),
            peer: Some(endpoint.clone()),
        };
        // 试用中的新版本每次连接计一次尝试；握手成功且环境准备完成才算健康（ADR 0014）。
        config.trial.begin();
        let connected = connect(&config, hello, &recent).await;
        match &connected {
            Ok(_) => {}
            Err(error) if unreachable(error) => config.trial.end(update::Attempt::Unreachable),
            // 被控制面拒绝（凭据、停用……）也在这里：试用中的新版本一启动就被拒绝，多半是它自己的毛病
            // （握手写错了、没带上凭据）；算作失败，连续失败后回滚到旧版本，回滚之后的旧版本被拒绝时照旧
            // 不退出（下面）。不算的话它永远不回滚，也收不到修好的下一个版本。
            Err(_) => config.trial.end(update::Attempt::Failed),
        }
        match connected {
            Ok(connection) => {
                // 校验能力端口票据要的：项目、公钥、控制面此刻的时间（#504）。
                runtime.host.trust.welcome(&connection.welcome);
                // 握手成功不重置重连的等待：连得稳了才重置（[`STABLE_CONNECTION`]，见下面 serve 结束之后）。
                if rejections.accepted() {
                    eprintln!("控制面接受了这台 Agent 的连接（之前被拒绝）");
                }
                // uv 和共享 venv 在收到 Welcome 之后才准备：控制面在 Welcome 里下发镜像配置（ADR 0012）。
                // 准备失败时 Agent 退出，不带着坏环境继续连接。
                // 本机的覆盖优先。节点包依赖（`uv pip install`）是 Agent 唯一访问 PyPI 的 uv 调用：
                // SDK 运行时 `--no-deps` 安装，`uv venv` 不解析包。
                let mirrors = Mirrors::new(&connection.welcome, &config.mirrors);
                *runtime.installer.index_url.lock().unwrap() =
                    mirrors.pypi().map(|(url, _)| url.to_string());
                // 控制面的包索引（#556）：平台自己的包（标准节点包 sfly-std）只从这里取；旧版本控制面不带这个字段。
                *runtime.installer.package_index.lock().unwrap() =
                    environment::package_index(&connection.welcome);
                if let Err(error) = prepare_environment(&config, &runtime, &mirrors).await {
                    // 试用中的新版本：计一次失败，以 systemd 会重启的退出码退出，连续失败后回滚；
                    // 否则以固定退出码退出，systemd 不再重启。
                    if config.trial.in_trial() {
                        config.trial.end(update::Attempt::Failed);
                        return Err(update::TrialFailed(error).into());
                    }
                    return Err(error.into());
                }
                runtime.readiness.mark_ready();
                config.trial.end(update::Attempt::Healthy);
                // SDK 运行时与 Agent 版本不一致（或还没装）时，先从控制面下载安装，再开始接收任务。
                runtime.ensure_sdk(&connection.welcome).await;
                emit(serde_json::json!({ "event": "welcome", "name": config.name }));
                for disposition in &connection.welcome.dispositions {
                    if disposition.action() != TaskAction::Abandon {
                        continue;
                    }
                    eprintln!(
                        "control plane abandoned task {} attempt {}",
                        disposition.task_id, disposition.attempt
                    );
                    abandon_task(
                        &runtime.ledger,
                        &runtime.telemetry,
                        &disposition.task_id,
                        disposition.attempt,
                    );
                }
                // 版本与控制面不一致：控制面不再派新任务；能自更新时开始（或继续）更新，在心跳里上报更新状态（ADR 0014）。
                updater.on_welcome(&connection.welcome);
                // 主机快照（#287）：按 Welcome 下发的间隔开始采集，连上先发一份（旧版本控制面不带这个字段，0 用默认值）。
                host_snapshots.connected(connection.welcome.host_snapshot_interval_ms);
                // 这条连接上控制面会不会按确认释放遥测（#1166）：每次握手重新判定；`sent` 回到确认点，
                // 上一次连接上没被确认的内容从确认点之后重放。旧控制面不带这一位，退回「交给传输层就释放」。
                telemetry_rx.connected(connection.welcome.telemetry_acks);
                let channels = Channels {
                    installs: &mut installs_rx,
                    telemetry: &mut telemetry_rx,
                    host: &mut host_snapshots,
                };
                let served_at = tokio::time::Instant::now();
                match serve(
                    connection, &runtime, channels, &updater, &mut sweep, &recent,
                )
                .await
                {
                    Ok(()) => eprintln!("control plane closed the stream"),
                    Err(error) => {
                        eprintln!("connection lost: {error:#}");
                        // 是哪一条消息让网关断开了连接：多大、上限多少、是哪一种、属于哪个任务（#745）。
                        if let Some((size, limit)) = message_over_limit(&error) {
                            eprintln!(
                                "{}",
                                oversize::exceeded_line(size, limit, &recent.culprit(size))
                            );
                        }
                        // 控制面用「消息超过上限」拒绝了这条连接：超过上限的结果不能再原样重发（每次重连都先重发
                        // 没 Ack 的结果，每次都被拒），换成失败再发（#723）。被拒的是遥测时没有结果超过上限，不动。
                        if let Some(limit) = message_limit_exceeded(&error) {
                            let replaced = runtime.ledger.replace_results_over(limit);
                            if replaced > 0 {
                                eprintln!(
                                    "控制面收一条消息最多 {limit} 字节：{replaced} 个任务的结果超过它，已换成失败，重连后发出"
                                );
                            }
                        }
                    }
                }
                // 这条连接结束了（正常关闭或断线）：停止采集，重连后再开始。
                host_snapshots.disconnected();
                if served_at.elapsed() >= config.stable_connection {
                    backoff.stable();
                }
            }
            Err(error) => {
                // 控制面明确拒绝了这条连接：不退出（退出了 systemd 每 5 秒拉起一次，等于快速重试），退避重试；
                // 原因只在第一次和变了的时候打一行，不带凭据的任何部分（只有控制面回的说明）。
                if let Some(status) = rejection(&error) {
                    let (wait, report) = rejections.rejected(status);
                    if report {
                        eprintln!(
                            "控制面拒绝了这台 Agent 的连接（{:?}）：{}。Agent 不会退出，等管理员在控制面处理好之后自己连上；\
                             重试的间隔从 {} 秒翻倍到最长 {} 秒，原因不变时不再重复提示",
                            status.code(),
                            status.message(),
                            config.rejected_retry_min.as_secs_f64(),
                            config.rejected_retry_max.as_secs_f64(),
                        );
                    }
                    tokio::time::sleep(wait).await;
                    continue;
                }
                eprintln!("cannot connect: {error:#}");
                // Hello 自己超过上限（#724 的握手上限）也走这里：写明是哪一条（#745）。
                if let Some((size, limit)) = message_over_limit(&error) {
                    eprintln!(
                        "{}",
                        oversize::exceeded_line(size, limit, &recent.culprit(size))
                    );
                }
            }
        }
        tokio::time::sleep(backoff.failed()).await;
    }
}

/// 控制面因为一条消息超过它的上限（`readMaxBytes`，#674）结束了这条连接时，说明里的声明大小与上限（字节，见
/// [`oversize::size_and_limit`]）。不是这个错（别的状态码、别的说明）返回 None：不误报。
fn message_over_limit(error: &anyhow::Error) -> Option<(usize, usize)> {
    let status = error
        .chain()
        .find_map(|e| e.downcast_ref::<tonic::Status>())
        .filter(|status| status.code() == tonic::Code::ResourceExhausted)?;
    oversize::size_and_limit(status.message())
}

/// 控制面因为一条消息超过它的上限（`readMaxBytes`，#674）结束了这条连接：返回它说的上限（字节）。
/// 控制面回的状态是 `resource_exhausted`，说明是 `message size <声明的大小> is larger than configured readMaxBytes <上限>`。
fn message_limit_exceeded(error: &anyhow::Error) -> Option<usize> {
    let status = error
        .chain()
        .find_map(|e| e.downcast_ref::<tonic::Status>())
        .filter(|status| status.code() == tonic::Code::ResourceExhausted)?;
    let (_, after) = status.message().split_once("readMaxBytes ")?;
    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// 任务目录的定期扫描（[`Runtime::sweep`]）。
pub(super) struct Sweep {
    pub(super) next: tokio::time::Instant,
    interval: Duration,
}

impl Sweep {
    /// 到了扫描时间：返回 true 并安排下一次。
    pub(super) fn due(&mut self) -> bool {
        let now = tokio::time::Instant::now();
        if now < self.next {
            return false;
        }
        self.next = now + self.interval;
        true
    }
}

/// 控制面明确拒绝了这条连接（握手时回 `Unauthenticated`、`PermissionDenied` 或 `FailedPrecondition`）：凭据无效、被吊销、
/// 名字和凭据不一致、Agent 被停用、旧方式的连接顶不掉带凭据的同名连接、版本低于控制面最低支持的版本（#436，要手动升级）……
/// 返回控制面的状态（里面是它写的原因）。
fn rejection(error: &anyhow::Error) -> Option<&tonic::Status> {
    error
        .chain()
        .find_map(|e| e.downcast_ref::<tonic::Status>())
        .filter(|status| {
            matches!(
                status.code(),
                tonic::Code::Unauthenticated
                    | tonic::Code::PermissionDenied
                    | tonic::Code::FailedPrecondition
            )
        })
}

/// 普通重连的名义等待：从 `min` 开始每次翻倍、最多 `max`，连得稳（[`Config::stable_connection`]）之后重置。
///
/// 每次实际等的是当下名义值的一半到全部（[`jittered`]）：抖动只改这一次等多久，**翻倍仍按名义值算**。
/// 先抖再翻倍（`next = jittered(next) * 2`）会让退避变成随机游走，`max` 也不再是真实上限（#1132）。
struct Backoff {
    min: Duration,
    max: Duration,
    next: Duration,
}

impl Backoff {
    fn new(min: Duration, max: Duration) -> Self {
        Self {
            min,
            max,
            next: min,
        }
    }

    /// 断了一次（连不上，或连上了没撑过 `stable_connection`）：返回这一次实际等多久，再把名义值往前翻一倍。
    fn failed(&mut self) -> Duration {
        let wait = jittered(self.next);
        self.next = (self.next * 2).min(self.max);
        wait
    }

    /// 连得稳了：名义值回到起点。
    fn stable(&mut self) {
        self.next = self.min;
    }
}

/// 被控制面拒绝之后的重试：下一次等多久，和上一次打印过的原因。
///
/// 等待从 `min` 开始每次翻倍、最多 `max`，连上一次就重置；加抖动时每次实际等的是算出来的时长的一半到全部
/// （[`jittered`]）：管理员一次吊销、停用很多台 Agent 之后，它们不按同一个节奏一起重试。原因（状态码加说明）和上一次
/// 打印的不同才再打一行，同一个原因反复被拒绝时不刷屏。
struct Rejections {
    min: Duration,
    max: Duration,
    jitter: bool,
    next: Duration,
    reported: Option<(tonic::Code, String)>,
}

impl Rejections {
    fn new(min: Duration, max: Duration, jitter: bool) -> Self {
        Self {
            min,
            max,
            jitter,
            next: min,
            reported: None,
        }
    }

    /// 又被拒绝了一次：返回这次要等多久，和要不要打印原因（第一次，或原因和上一次打印的不同）。
    fn rejected(&mut self, status: &tonic::Status) -> (Duration, bool) {
        let reason = (status.code(), status.message().to_string());
        let report = self.reported.as_ref() != Some(&reason);
        if report {
            self.reported = Some(reason);
        }
        let wait = self.next;
        self.next = (self.next * 2).min(self.max);
        (if self.jitter { jittered(wait) } else { wait }, report)
    }

    /// 连上了：重置等待；之前被拒绝过时返回 true。
    fn accepted(&mut self) -> bool {
        self.next = self.min;
        self.reported.take().is_some()
    }
}

/// `wait` 的一半到全部之间的一个随机时长（上限不变，所以「最长 5 分钟」仍然成立）。
/// 随机数取自标准库的 `RandomState`（每个进程的种子由系统随机给出），不为这一处多引入一个依赖。
fn jittered(wait: Duration) -> Duration {
    use std::hash::BuildHasher as _;
    let half = wait / 2;
    let span = u64::try_from(half.as_nanos()).unwrap_or(u64::MAX).max(1);
    half + Duration::from_nanos(std::collections::hash_map::RandomState::new().hash_one(0u8) % span)
}

/// 连不上控制面（建立连接失败，或 gRPC 报告不可用）：与「连上了却握手失败」区分，前者不算新版本的失败。
fn unreachable(error: &anyhow::Error) -> bool {
    error.chain().any(|e| {
        e.downcast_ref::<tonic::transport::Error>().is_some()
            || e.downcast_ref::<tonic::Status>()
                .is_some_and(|s| s.code() == tonic::Code::Unavailable || from_transport(s))
    })
}

/// 连接中途断了时 tonic 在本地生成的、带原因的状态；控制面自己发回来的状态没有原因。
fn from_transport(status: &tonic::Status) -> bool {
    std::error::Error::source(status).is_some()
}

/// 准备 uv（Agent 管理的 uv 不存在时从镜像安装）和共享 venv（不存在时创建）；已经准备好时只检查 uv 能运行。
async fn prepare_environment(
    config: &Config,
    runtime: &Runtime,
    mirrors: &Mirrors,
) -> Result<(), environment::EnvironmentError> {
    let setup = Setup {
        uv: &config.uv,
        manage_uv: config.manage_uv,
        mirrors,
        scratch: &runtime.scratch,
        user_agent: &config.user_agent,
    };
    let installed = setup.ensure_uv().await?;
    if installed {
        emit(serde_json::json!({ "event": "uv_installed", "path": config.uv }));
    }
    // 安装后（自更新后）的首次启动：更新一次 uv，刚装的 uv 已是最新版不再更新；只尝试一次，失败只告警。
    if config.manage_uv
        && let Some(marker) = config
            .uv
            .parent()
            .map(|dir| dir.join(environment::UV_UPDATE_MARKER))
        && marker.exists()
    {
        if !installed {
            match setup.update_uv().await {
                Ok(()) => emit(serde_json::json!({ "event": "uv_updated", "path": config.uv })),
                Err(error) => eprintln!(
                    "warning: 更新 uv 失败，继续使用现有的 uv。失败的命令：{}\n{}",
                    error.command,
                    error.output.trim_end()
                ),
            }
            // 更新把 uv 弄坏了时不能继续。
            setup.check_uv().await?;
        }
        if let Err(error) = std::fs::remove_file(&marker) {
            eprintln!("warning: cannot remove {}: {error}", marker.display());
        }
    }
    let venv = &runtime.inventory.venv;
    if setup.ensure_venv(venv, config.python.as_deref()).await? {
        emit(serde_json::json!({ "event": "venv_created", "path": venv.root() }));
    }
    Ok(())
}

#[cfg(test)]
mod limit_tests {
    use super::*;

    fn exhausted(message: &str) -> anyhow::Error {
        anyhow::Error::from(tonic::Status::resource_exhausted(message)).context("wrapped")
    }

    #[test]
    fn the_limit_is_read_from_the_control_planes_status() {
        let error =
            exhausted("message size 83886081 is larger than configured readMaxBytes 83886080");
        assert_eq!(message_limit_exceeded(&error), Some(83_886_080));
        let at_the_end = exhausted("larger than configured readMaxBytes 4194304");
        assert_eq!(message_limit_exceeded(&at_the_end), Some(4_194_304));
    }

    #[test]
    fn the_size_and_limit_are_only_read_from_a_resource_exhausted_status() {
        let error =
            exhausted("message size 83886081 is larger than configured readMaxBytes 83886080");
        assert_eq!(message_over_limit(&error), Some((83_886_081, 83_886_080)));
        // 只认 `resource_exhausted`：同一个说明换了状态码就不是这条路径上的错，不写那一行。
        let other_code = anyhow::Error::from(tonic::Status::internal(
            "message size 9 is larger than configured readMaxBytes 8",
        ));
        assert_eq!(message_over_limit(&other_code), None);
        // 只有上限、没有声明大小：那是给 #723 换结果的宽松解析认的，这里不认。
        assert_eq!(
            message_over_limit(&exhausted("larger than configured readMaxBytes 4194304")),
            None
        );
        assert_eq!(message_over_limit(&anyhow::anyhow!("plain")), None);
    }

    #[test]
    fn other_errors_are_not_a_message_limit() {
        assert_eq!(
            message_limit_exceeded(&exhausted("too many requests")),
            None
        );
        assert_eq!(
            message_limit_exceeded(&exhausted("readMaxBytes unknown")),
            None
        );
        let other_code = anyhow::Error::from(tonic::Status::internal(
            "message size 9 is larger than configured readMaxBytes 8",
        ));
        assert_eq!(message_limit_exceeded(&other_code), None);
        assert_eq!(message_limit_exceeded(&anyhow::anyhow!("plain")), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(code: tonic::Code, message: &str) -> tonic::Status {
        tonic::Status::new(code, message)
    }

    #[test]
    fn only_unauthenticated_permission_denied_and_failed_precondition_are_rejections() {
        for code in [
            tonic::Code::Unauthenticated,
            tonic::Code::PermissionDenied,
            tonic::Code::FailedPrecondition,
        ] {
            let error = anyhow::Error::new(status(code, "no")).context("wait for welcome");
            assert!(rejection(&error).is_some(), "{code:?}");
        }
        for code in [
            tonic::Code::Unavailable,
            tonic::Code::InvalidArgument,
            tonic::Code::Internal,
            tonic::Code::Unknown,
        ] {
            let error = anyhow::Error::new(status(code, "no")).context("open agent stream");
            assert!(rejection(&error).is_none(), "{code:?}");
        }
        assert!(rejection(&anyhow::anyhow!("connect refused")).is_none());
    }

    /// 连接中途断了时在本地生成的状态，带传输层的原因。
    fn local_status_with_cause() -> tonic::Status {
        let mut status =
            tonic::Status::unknown("h2 protocol error: error reading a body from connection");
        status.set_source(std::sync::Arc::new(std::io::Error::from(
            std::io::ErrorKind::BrokenPipe,
        )));
        status
    }

    #[test]
    fn a_silently_broken_connection_counts_as_unreachable() {
        let error = anyhow::Error::new(local_status_with_cause()).context("wait for welcome");
        assert!(unreachable(&error));
    }

    #[test]
    fn a_status_sent_by_the_control_plane_is_not_unreachable() {
        // 控制面自己发回来的状态没有原因，哪怕代码是 Unknown。
        let error =
            anyhow::Error::new(status(tonic::Code::Unknown, "x")).context("open agent stream");
        assert!(!unreachable(&error));
        for code in [
            tonic::Code::Unauthenticated,
            tonic::Code::PermissionDenied,
            tonic::Code::FailedPrecondition,
        ] {
            let error = anyhow::Error::new(status(code, "no")).context("wait for welcome");
            assert!(!unreachable(&error), "{code:?}");
        }
    }

    #[test]
    fn unavailable_and_transport_errors_stay_unreachable() {
        let error =
            anyhow::Error::new(status(tonic::Code::Unavailable, "x")).context("open agent stream");
        assert!(unreachable(&error));
        let transport = tonic::transport::Endpoint::new("not a url")
            .map(|_| ())
            .unwrap_err();
        let error = anyhow::Error::new(transport).context("connect to control plane");
        assert!(unreachable(&error));
        assert!(!unreachable(&anyhow::anyhow!("plain")));
    }

    #[test]
    fn the_wait_doubles_up_to_the_cap_and_resets_after_a_connection() {
        let mut rejections =
            Rejections::new(Duration::from_secs(30), Duration::from_secs(300), false);
        let rejected = status(tonic::Code::Unauthenticated, "吊销了");
        let waits: Vec<u64> = (0..7)
            .map(|_| rejections.rejected(&rejected).0.as_secs())
            .collect();
        assert_eq!(waits, [30, 60, 120, 240, 300, 300, 300]);
        assert!(rejections.accepted(), "之前被拒绝过");
        assert!(!rejections.accepted(), "没有被拒绝过的不再提示");
        assert_eq!(rejections.rejected(&rejected).0.as_secs(), 30);
    }

    #[test]
    fn with_jitter_every_wait_is_between_half_and_all_of_the_backoff_and_they_differ() {
        let rejected = status(tonic::Code::Unauthenticated, "吊销了");
        let mut distinct = std::collections::HashSet::new();
        for _ in 0..200 {
            let mut rejections =
                Rejections::new(Duration::from_secs(30), Duration::from_secs(300), true);
            for base in [30, 60, 120, 240, 300, 300] {
                let wait = rejections.rejected(&rejected).0;
                assert!(
                    wait >= Duration::from_secs(base) / 2 && wait <= Duration::from_secs(base),
                    "{wait:?} 不在 {base} 秒的一半到全部之间"
                );
                if base == 30 {
                    distinct.insert(wait);
                }
            }
        }
        // 第一次重试的等待在 15 到 30 秒之间随机：200 次里不会只有几个值（没有抖动时恰好是 30 秒一个值）。
        assert!(distinct.len() > 100, "只有 {} 个不同的值", distinct.len());
    }

    #[test]
    fn a_reason_is_reported_the_first_time_and_when_it_changes() {
        let mut rejections = Rejections::new(Duration::from_secs(1), Duration::from_secs(8), false);
        let revoked = status(tonic::Code::Unauthenticated, "吊销了");
        let disabled = status(tonic::Code::PermissionDenied, "停用了");
        let reports: Vec<bool> = [&revoked, &revoked, &revoked, &disabled, &disabled, &revoked]
            .into_iter()
            .map(|s| rejections.rejected(s).1)
            .collect();
        assert_eq!(reports, [true, false, false, true, false, true]);
        // 说明一样、状态码不一样也是不同的原因。
        let same_text = status(tonic::Code::PermissionDenied, "吊销了");
        assert!(rejections.rejected(&same_text).1);
    }

    /// 名义值 500 毫秒翻到 10 秒时每一轮的名义时长。
    const NOMINAL: [u64; 7] = [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000];

    #[test]
    fn every_reconnect_wait_is_between_half_and_all_of_the_nominal_backoff() {
        // 抖动只挪这一次等多久：每一轮实际等的是那一刻名义值的一半到全部（不含全部）。先抖再翻倍的话，
        // 下一轮的下界对不上名义值——退避成了随机游走，#1132 要的是名义值照旧从 500 毫秒翻到 10 秒。
        for _ in 0..200 {
            let mut backoff = Backoff::new(Duration::from_millis(500), Duration::from_secs(10));
            for nominal in NOMINAL.map(Duration::from_millis) {
                let wait = backoff.failed();
                assert!(
                    wait >= nominal / 2,
                    "{wait:?} 不到名义值 {nominal:?} 的一半：翻倍被抖动带着走了"
                );
                assert!(wait < nominal, "{wait:?} 到了名义值 {nominal:?}：没有抖动");
            }
        }
    }

    #[test]
    fn a_reconnect_wait_is_random_not_the_nominal_value() {
        let mut distinct = std::collections::HashSet::new();
        for _ in 0..200 {
            let mut backoff = Backoff::new(Duration::from_millis(500), Duration::from_secs(10));
            distinct.insert(backoff.failed());
        }
        // 没有抖动时 200 次都是同一个 500 毫秒（250 到 500 毫秒之间有五亿个纳秒值）。
        assert!(distinct.len() > 100, "只有 {} 个不同的值", distinct.len());
    }

    #[test]
    fn a_stable_connection_puts_the_wait_back_to_the_minimum() {
        // 去掉 `stable()` 的重置：七轮之后名义值停在 10 秒，这一次等的是 5 到 10 秒，必红。
        let mut backoff = Backoff::new(Duration::from_millis(500), Duration::from_secs(10));
        for _ in NOMINAL {
            backoff.failed();
        }
        backoff.stable();
        let wait = backoff.failed();
        assert!(
            wait >= Duration::from_millis(250) && wait < Duration::from_millis(500),
            "{wait:?} 不在 500 毫秒的一半到全部之间：连得稳之后没有回到最短"
        );
    }
}
