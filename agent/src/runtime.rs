//! Agent 运行时（[`Runtime`]）：已安装的节点包、执行任务、安装节点包和 SDK、加载开发版本。

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, RwLock, mpsc};

use crate::dev::{DEV_VERSION, DevRegistry, DevReply, DevRequest};
use crate::install::Installer;
use crate::ledger::Ledger;
use crate::proto::{
    AssignTask, ErrorKind, InstallState, InstallStatus, InstalledPackage, TaskResult, Welcome,
};
use crate::venv::{Installed, SharedVenv};
use crate::{artifacts, calls, capabilities, executor, logs, readiness, retention, sdk, secret};

/// 向标准输出写一条事件。
pub(super) fn emit(event: serde_json::Value) {
    println!("{event}");
}

/// 共享 venv 中已安装节点包的缓存。
pub(super) struct Inventory {
    pub(super) venv: SharedVenv,
    pub(super) installed: Mutex<Installed>,
}

impl Inventory {
    /// 重新读取已安装的节点包；失败时记录日志并视为没有安装任何包。
    pub(super) async fn refresh(&self) -> Vec<InstalledPackage> {
        // 共享 venv 还没创建（在 Welcome 之后创建）：没有安装任何包。
        let installed = match self.venv.installed().await {
            Err(_) if !self.venv.python().exists() => Installed::default(),
            Ok(installed) => installed,
            Err(error) => {
                eprintln!("cannot list packages in shared venv: {error:#}");
                Installed::default()
            }
        };
        *self.installed.lock().await = installed;
        self.summary().await
    }

    async fn summary(&self) -> Vec<InstalledPackage> {
        self.installed
            .lock()
            .await
            .packages
            .iter()
            .map(|p| InstalledPackage {
                name: p.name.clone(),
                version: p.version.clone(),
            })
            .collect()
    }

    /// 任务需要的包版本已安装时给出节点入口（包里没有该节点时是 config_error 结果）。
    async fn find(&self, task: &AssignTask) -> Option<Result<String, TaskResult>> {
        let installed = self.installed.lock().await;
        let package = installed.packages.iter().find(|p| p.name == task.package)?;
        if package.version != task.package_version {
            return None;
        }
        Some(match package.nodes.iter().find(|n| n.name == task.node) {
            Some(node) => Ok(node.entry.clone()),
            None => Err(executor::failure(
                task,
                ErrorKind::ConfigError,
                format!(
                    "节点包 {}@{} 中没有节点 {}",
                    task.package, task.package_version, task.node
                ),
            )),
        })
    }
}

pub(super) struct Runtime {
    /// 这台 Agent：名称、上报的版本，和能力需要的设置（[`Config`](crate::Config) 里来的，启动时构造一次）。
    pub(super) host: capabilities::Host,
    pub(super) inventory: Inventory,
    pub(super) dev: DevRegistry,
    pub(super) installer: Installer,
    pub(super) work_dir: PathBuf,
    /// 后台进程目录的根目录（[`Config::procs_dir`](crate::Config::procs_dir)）。
    pub(super) procs_dir: PathBuf,
    /// 任务目录的保留期（[`Config::task_dir_retention`](crate::Config::task_dir_retention)）。
    pub(super) retention: Duration,
    /// 任务目录和后台进程目录各自从哪一刻开始算保留期。
    pub(super) dirs: retention::Tracker,
    /// [`Config::log_forward_rate`](crate::Config::log_forward_rate)。
    pub(super) log_forward_rate: u64,
    /// 安装与启动新任务互斥：启动任务（查找入口到子进程启动）持有读锁，安装持有写锁。
    /// 已经在运行的任务不持有锁，安装期间照常运行。
    pub(super) gate: RwLock<()>,
    pub(super) installs: mpsc::UnboundedSender<InstallStatus>,
    /// 任务的日志与进度（[`logs`]）。
    pub(super) telemetry: logs::Telemetry,
    /// 手上的任务：每个（任务, 尝试）在派发协议里的阶段，和它们属于哪次运行（[`ledger`](crate::ledger)）。
    pub(super) ledger: Ledger,
    /// 任务结束后上传产物（[`artifacts`]）。
    pub(super) uploader: artifacts::Uploader,
    /// 下载 SDK 运行时用。
    pub(super) http: reqwest::Client,
    pub(super) uv: PathBuf,
    pub(super) scratch: PathBuf,
    /// 本地 socket（[`socket`](crate::socket)）：执行器的 `SFLY_AGENT_SOCKET`，节点经它调用 Agent 能力。
    pub(super) agent_socket: PathBuf,
    /// 节点调用另一台 Agent 的能力时用的连接（[`calls`]）。
    pub(super) peers: calls::Peers,
    /// 本机环境（uv、共享 venv）是否已准备好（#1133）。
    pub(super) readiness: crate::readiness::Readiness,
}

impl Runtime {
    pub(super) async fn run_task(&self, task: AssignTask, cancel: executor::CancelSignal) {
        let upload_cancel = cancel.clone();
        let result = match self.start_task(&task).await {
            // 安装期间收到的取消在子进程启动后立即生效。
            Ok(running) => {
                self.ledger.started(&task.task_id, task.attempt);
                let dir = running.artifacts_dir();
                // 超时进入收尾时间时，这个任务正在进行的能力调用也放弃（和取消同一个口径，结局不变）。
                let wind_down = || {
                    self.ledger.cancel(&task.task_id, task.attempt, false);
                };
                let result = running.wait(cancel, wind_down).await;
                // 产物先于结果上传：结果上报后控制面不再接受这个任务的产物。上传期间到的取消请求打断上传
                // （开始上传之前已经有的，包括超时进入收尾时间时发的那一次，不打断）。
                self.uploader
                    .finish(&task, &dir, result, upload_cancel)
                    .await
            }
            Err(result) => result,
        };
        // 任务到这里结束（产物也已上传）：打上这一刻的 Agent 时间与单调时钟读数。
        let result = executor::stamp_end(result);
        let status = result.status();
        self.ledger.finish(result);
        // 结果已经交出、台账里的任务已经换了阶段之后才打这一行：测试据此等到这一刻（agent/tests/recovery.rs）。
        eprintln!(
            "task {} attempt {} finished: {status:?}",
            task.task_id, task.attempt
        );
    }

    /// 节点调用 Agent 能力（[`calls::serve`]）：按请求里的任务找到它的名单和取消信号；任务不在手上时拒绝。
    pub(super) async fn call(
        &self,
        request: calls::CallRequest,
        reader: impl tokio::io::AsyncRead + Unpin + Send,
        writer: impl tokio::io::AsyncWrite + Send + Sync + 'static,
    ) {
        let task = self.ledger.calls_of(&request.task_id, request.attempt);
        calls::serve(request, reader, writer, &self.host, task, &self.peers).await;
    }

    /// 任务的结果被 Ack：任务落定时（[`Ledger::ack`]），写结束标记或删除任务目录（[`retention::Tracker::task_acked`]）；
    /// 它所属的运行没有别的任务还在手上时，运行的后台进程目录开始算保留期（[`retention::Tracker::run_ended`]）。
    pub(super) fn acked(&self, task_id: &str, attempt: u32) {
        let Some(settled) = self.ledger.ack(task_id, attempt) else {
            return;
        };
        self.dirs
            .task_acked(&self.work_dir, task_id, self.retention);
        if let Some(run_id) = settled.run_ended {
            self.dirs.run_ended(&run_id);
        }
    }

    /// 在后台扫描工作目录和后台进程目录，删除超过保留期的任务目录（[`retention::Tracker::sweep`]）和运行目录
    /// （[`retention::Tracker::sweep_procs`]）：手上的任务按现在的快照，删除前再查一次（扫描期间可能收到新任务）。
    pub(super) fn sweep(self: &Arc<Self>) {
        let held: HashSet<String> = self.ledger.held().into_iter().map(|t| t.task_id).collect();
        // 不再在手上的任务：没有等到 Ack 的（被控制面放弃的）从现在开始算保留期。
        for task_id in self.ledger.forget_runs_except(&held) {
            self.dirs.task_released(&task_id);
        }
        let runtime = self.clone();
        tokio::task::spawn_blocking(move || {
            let is_held =
                |task_id: &str| held.contains(task_id) || runtime.ledger.holds_task(task_id);
            runtime
                .dirs
                .sweep(&runtime.work_dir, runtime.retention, is_held);
            runtime
                .dirs
                .sweep_procs(&runtime.procs_dir, runtime.retention, |run_id| {
                    runtime
                        .ledger
                        .tasks_of_run(run_id)
                        .iter()
                        .any(|task_id| is_held(task_id))
                });
        });
    }

    async fn start_task(&self, task: &AssignTask) -> Result<executor::Running, TaskResult> {
        if task.package_version == DEV_VERSION && self.dev.get(&task.package).is_none() {
            return Err(executor::failure(
                task,
                ErrorKind::EnvError,
                format!(
                    "开发版本 {}@{DEV_VERSION} 没有在 Agent {} 上加载：开发版本只能在用 sfly dev 加载了它的 Agent 上执行",
                    task.package, self.host.name
                ),
            ));
        }
        {
            let _starting = self.gate.read().await;
            if let Some(entry) = self.inventory.find(task).await {
                return self.start(task, &entry?).await;
            }
        }
        let installing = self.gate.write().await;
        // 等锁期间可能已被其他任务装好；缓存也可能过期，重新读取一次。
        if self.inventory.find(task).await.is_none() {
            self.inventory.refresh().await;
        }
        if self.inventory.find(task).await.is_none() {
            self.install(task).await?;
        }
        let _starting = installing.downgrade();
        match self.inventory.find(task).await {
            Some(entry) => self.start(task, &entry?).await,
            None => Err(executor::failure(
                task,
                ErrorKind::EnvError,
                format!(
                    "节点包 {}@{} 安装后仍不在共享 venv 中",
                    task.package, task.package_version
                ),
            )),
        }
    }

    async fn start(&self, task: &AssignTask, entry: &str) -> Result<executor::Running, TaskResult> {
        let settings = executor::Settings {
            work_root: &self.work_dir,
            procs_root: &self.procs_dir,
            grace: self.host.terminate_grace,
            log_forward_rate: self.log_forward_rate,
            agent_socket: &self.agent_socket,
        };
        executor::start(
            &self.inventory.venv,
            &settings,
            task,
            entry,
            &self.telemetry,
        )
        .await
    }

    fn install_status(
        &self,
        package: &str,
        version: &str,
        task_id: &str,
        state: InstallState,
        output: String,
        installed_packages: Vec<InstalledPackage>,
    ) -> InstallStatus {
        InstallStatus {
            package: package.to_string(),
            version: version.to_string(),
            state: state.into(),
            task_id: task_id.to_string(),
            output,
            installed_packages,
            dev_packages: self.dev.list().iter().map(|e| e.to_proto()).collect(),
        }
    }

    /// 下载并安装任务需要的包版本（调用方持有写锁），通过 InstallStatus 上报状态。
    /// 开发版本用登记的可编辑 wheel 重新安装（它可能被已发布版本替换掉了）。
    async fn install(&self, task: &AssignTask) -> Result<(), TaskResult> {
        let status = |state: InstallState, output: String, installed_packages| {
            self.install_status(
                &task.package,
                &task.package_version,
                &task.task_id,
                state,
                output,
                installed_packages,
            )
        };
        let _ = self.installs.send(status(
            InstallState::Installing,
            String::new(),
            self.inventory.summary().await,
        ));
        let requires = self.inventory.installed.lock().await.requires.clone();
        let outcome = match self.dev.get(&task.package) {
            Some((_, wheel)) if task.package_version == DEV_VERSION => {
                self.installer
                    .install_dev(&task.package, &wheel, &requires)
                    .await
            }
            _ => self.installer.install(task, &requires).await,
        };
        let installed = self.inventory.refresh().await;
        match outcome {
            Ok(output) => {
                let _ = self
                    .installs
                    .send(status(InstallState::Installed, output, installed));
                Ok(())
            }
            Err(error) => {
                eprintln!("{}", error.message);
                let output = if error.output.is_empty() {
                    error.message.clone()
                } else {
                    error.output
                };
                let _ = self
                    .installs
                    .send(status(InstallState::Failed, output, installed));
                Err(executor::failure(task, ErrorKind::EnvError, error.message))
            }
        }
    }
}

impl Runtime {
    /// 共享 venv 里的 SDK 运行时与 Agent 版本不一致（或没有安装）时，按 Welcome 给出的地址下载安装
    /// （[`sdk`]；与启动新任务互斥）。版本一致时不重装；控制面没有提供地址时只记日志，任务照常尝试执行。
    pub(super) async fn ensure_sdk(&self, welcome: &Welcome) {
        let venv = &self.inventory.venv;
        let version = self.host.version.as_str();
        let installed = sdk::installed_version(venv).await;
        if installed.as_deref() == Some(version) {
            return;
        }
        if welcome.sdk_wheel_url.is_empty() {
            eprintln!(
                "shared venv has SDK {} but the agent is {version}, and the control plane offers no SDK wheel for it",
                installed.as_deref().unwrap_or("(none)")
            );
            return;
        }
        let _installing = self.gate.write().await;
        match sdk::install(
            &self.http,
            &self.uv,
            venv,
            &self.scratch,
            &welcome.sdk_wheel_url,
            &welcome.sdk_wheel_sha256,
        )
        .await
        {
            Ok(_) => {
                emit(serde_json::json!({ "event": "sdk_installed", "version": version }));
                self.inventory.refresh().await;
            }
            // 下载地址和 reqwest 的报错里的地址：用户名和密码换成掩码（#733）。
            Err(error) => eprintln!(
                "cannot install SDK runtime {version}: {}",
                secret::mask_userinfo(&format!("{error:#}"))
            ),
        }
    }

    /// 环境还在准备（刚启动、uv 或共享 venv 还不存在）时，等它准备完成再加载开发版本（#1133）；
    /// uv 和共享 venv 都已经在时（重启、断线重连）不等。
    async fn await_environment(&self) -> Result<(), String> {
        let present = self.uv.exists() && self.installer.venv.python().exists();
        if present {
            return Ok(());
        }
        eprintln!(
            "sfly dev 在等 Agent 准备环境（uv、共享 venv），最多等 {} 秒",
            readiness::DEV_WAIT.as_secs()
        );
        if self.readiness.wait(readiness::DEV_WAIT).await {
            return Ok(());
        }
        Err(format!(
            "Agent 还在准备环境（安装 uv、共享 venv），等了 {} 秒仍未完成，稍后再试；准备进度见 Agent 的日志",
            readiness::DEV_WAIT.as_secs()
        ))
    }

    /// 处理 `sfly dev`：登记开发版本，以可编辑方式装进共享 venv（与启动新任务互斥），上报控制面。
    pub(super) async fn load_dev(&self, request: DevRequest) -> DevReply {
        if let Err(message) = self.await_environment().await {
            return DevReply::error(message);
        }
        let _installing = self.gate.write().await;
        let (entry, wheel) = match self.dev.register(&request) {
            Ok(registered) => registered,
            Err(error) => return DevReply::error(format!("登记开发版本失败：{error:#}")),
        };
        let package = entry.package.as_str();
        let _ = self.installs.send(self.install_status(
            package,
            DEV_VERSION,
            "",
            InstallState::Installing,
            String::new(),
            self.inventory.summary().await,
        ));
        let requires = self.inventory.installed.lock().await.requires.clone();
        let outcome = self.installer.install_dev(package, &wheel, &requires).await;
        if outcome.is_err() {
            // 没装上的开发版本不算加载成功。
            self.dev.remove(package);
        }
        let installed = self.inventory.refresh().await;
        let (state, reply) = match outcome {
            Ok(output) => (
                InstallState::Installed,
                DevReply {
                    ok: true,
                    message: format!(
                        "已在 Agent {} 上加载开发版本 {package}@{DEV_VERSION}（源码 {}）",
                        self.host.name, entry.source
                    ),
                    output,
                },
            ),
            Err(error) => {
                eprintln!("{}", error.message);
                (
                    InstallState::Failed,
                    DevReply {
                        ok: false,
                        output: error.output,
                        message: error.message,
                    },
                )
            }
        };
        let _ = self.installs.send(self.install_status(
            package,
            DEV_VERSION,
            "",
            state,
            reply.output.clone(),
            installed,
        ));
        reply
    }
}
