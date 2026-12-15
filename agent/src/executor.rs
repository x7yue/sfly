//! 在共享 venv 中启动执行器子进程（`python -m sfly.runner`）运行一个任务。
//!
//! 本地协议（docs/ARCHITECTURE.md §5.4）：每个任务一个工作目录 `<work_dir>/<task_id>/`，
//!
//! | 环境变量 | 路径 |
//! |---|---|
//! | `SFLY_TASK` | `task.json`：入口、已解析的输入等 |
//! | `SFLY_OUTPUT` | `output.json`：执行器写入的结果 |
//! | `SFLY_ARTIFACTS` | `artifacts/`：产物目录（任务结束后由 [`crate::artifacts`] 上传） |
//! | `SFLY_ARTIFACTS_URL` | 产物下载地址前缀（`AssignTask.artifact_upload_url`，为空时不设置） |
//! | `SFLY_TASK_TOKEN` | 任务凭据（`AssignTask.task_token`，为空即旧版本控制面没带时不设置）：只在这次任务尝试有效，只能下载本项目任务的产物；SDK 下载产物时只对以控制面的前缀（`SFLY_ARTIFACTS_URL` 去掉结尾的 `tasks/<任务 ID>/artifacts/`）开头、后面接着 `tasks/` 的地址带它。不写进 `task.json`、不写日志、不落在任务目录里（#492） |
//! | `SFLY_ARTIFACT_LIMIT_BYTES` | 这个任务的产物合计上限（字节，`AssignTask.artifact_limit_bytes`，0 即旧版本控制面没带时不设置；SDK 的 `ctx.artifacts.limit_bytes`，#477） |
//! | `SFLY_EVENTS` | `events.fifo`：结构化日志、进度与指标（命名管道，启动执行器前由 Agent 创建并打开读端，ADR 0015） |
//! | `SFLY_CANCEL` | `cancel`：取消标记文件 |
//! | `SFLY_PROCS` | `<procs_dir>/<运行 ID>/`：这次运行的后台进程目录（不在任务目录里，不预先创建；运行 ID 不能用作目录名时不设置） |
//! | `SFLY_AGENT_SOCKET` | Agent 的本地 socket：节点经它调用 Agent 能力（[`crate::calls`]） |
//!
//! 执行器的标准输出 / 标准错误和事件管道由 [`crate::logs`] 合并转发给控制面，
//! 原始的标准输出 / 标准错误同时写到工作目录下的 `stdout.log` / `stderr.log`。失败消息里的标准错误尾部
//! 取自 Agent 内存，不读这个副本（#70）。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::clock;
use crate::logs::{EventsPipe, Pump, Telemetry};
use crate::process_tree::ProcessTree;
use crate::proto::{
    AgentMessage, AssignTask, ErrorKind, TaskError, TaskResult, TaskStarted, TaskStatus,
    agent_message,
};
use crate::venv::SharedVenv;

/// 节点输出（JSON 序列化之后）的大小上限：1 MB。执行器（`sdk/python/src/sfly/runner.py` 的 `MAX_OUTPUT_BYTES`）本地检查过，
/// 控制面（`apps/server/src/engine/output-limit.ts`）收到之后再检查一次；Agent 自己也检查：超过的结果不发出去，直接判失败
/// （#723：结果超过控制面一条消息的上限会被拒绝，没确认的结果每次重连都重发，一直被拒）。
pub const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// 失败结果里文字（`TaskError.message`）的大小上限：1 MiB，和节点输出的上限一样。更长的把中间省掉，开头（异常的类型和消息）
/// 和末尾（堆栈最里面的几帧）各留一半，写明省掉了多少（[`bound_error_text`]）。
pub const MAX_ERROR_TEXT_BYTES: usize = 1024 * 1024;
/// 出错位置（`TaskError.location`，「模块.函数 第 N 行」）的大小上限。
const MAX_LOCATION_BYTES: usize = 1024;
/// 读执行器写的 `output.json` 最多读这么多字节：旧版本的执行器失败时异常的文字同时写进 `message` 和 `traceback`，
/// 一份 8 MiB 的异常文字写出 16 MiB（新版本的执行器自己限长，写出的远小于这个数，碰不到它）。更大的不读，按执行器
/// 异常退出处理，附上标准错误的尾部（异常文字的末尾，堆栈在它前面）。读之前不知道多大，整份读进内存再解析，
/// 所以这个数也是一个任务结束时 Agent 在这件事上最多占的内存的量级。
const MAX_OUTPUT_FILE_BYTES: usize = 16 * 1024 * 1024;

/// 失败文字太长、Agent 要省掉中间时附在末尾的一句：旧版本的 SDK（执行器）写的说明和堆栈都不限长。
const OLDER_SDK_ADVICE: &str = "\n\n（失败的文字太长：节点包用的 SDK 是旧版本，不限长。升级 SDK 之后失败结果由执行器自己限长，\
     留着异常的类型、出错的位置和堆栈的最后几帧；完整的堆栈在任务日志的标准错误里。）";

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Output {
    Success { outputs: Value },
    Failed { error: RunnerError },
}

#[derive(Deserialize)]
struct RunnerError {
    message: String,
    #[serde(default)]
    traceback: String,
    /// 节点失败时出错的位置（「模块.函数 第 N 行」）；没有这个键、不是字符串（共用用例表 testdata/local-protocol-cases.json）
    /// 都当作没有：位置只是附带的信息，写错了不能让整份 output.json 读不出来。
    #[serde(default, deserialize_with = "string_or_none")]
    location: Option<String>,
    /// 执行器在调用节点之前就拒绝了输入（有节点没有声明的名字）时写 `config_error`；节点没接住
    /// `ctx.artifacts.save` 抛出的产物超限（`ArtifactLimitExceeded`）时写 `env_error`（和上传前发现超限同一个
    /// 类型，不按重试配置重试，#477）；没有这个键或是别的值，都是节点出错（共用用例表
    /// testdata/local-protocol-cases.json）。
    #[serde(default)]
    kind: Option<String>,
}

fn string_or_none<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(deserializer)? {
        Value::String(text) => Some(text),
        _ => None,
    })
}

impl RunnerError {
    fn error_kind(&self) -> ErrorKind {
        match self.kind.as_deref() {
            Some("config_error") => ErrorKind::ConfigError,
            Some("env_error") => ErrorKind::EnvError,
            _ => ErrorKind::NodeError,
        }
    }
}

pub fn success(task: &AssignTask, outputs: &Value) -> TaskResult {
    let outputs_json = outputs.to_string();
    // 和控制面（output-limit.ts）同一个判断、同一句话：超过 1 MB 的输出不发出去，直接判失败。
    if outputs_json.len() > MAX_OUTPUT_BYTES {
        return failure(
            task,
            ErrorKind::NodeError,
            format!("节点输出超过 1 MB 上限（{} 字节）", outputs_json.len()),
        );
    }
    TaskResult {
        task_id: task.task_id.clone(),
        attempt: task.attempt,
        status: TaskStatus::Success.into(),
        outputs_json,
        error: None,
        // 结束时的 Agent 时间与单调时钟读数在交出结果时统一打上（[`stamp_end`]）。
        ..Default::default()
    }
}

pub fn failure(task: &AssignTask, kind: ErrorKind, message: impl Into<String>) -> TaskResult {
    failure_at(task, kind, message, String::new())
}

/// 任务被取消的结果（和执行器取消节点时的结果一样，`kind` 不设）。节点已经成功、上传产物时被取消，Agent 也这样报（#648）。
pub fn cancelled(task: &AssignTask, message: impl Into<String>) -> TaskResult {
    result_with_error(
        task,
        TaskStatus::Cancelled,
        ErrorKind::Unspecified,
        message.into(),
        String::new(),
    )
}

/// 带出错位置的失败（节点代码里出错的那一行）；`location` 为空串表示没有。
pub fn failure_at(
    task: &AssignTask,
    kind: ErrorKind,
    message: impl Into<String>,
    location: String,
) -> TaskResult {
    result_with_error(task, TaskStatus::Failed, kind, message.into(), location)
}

/// 带错误的结果（失败、取消）：构造它的只有这一处，所以每一条结果里的文字都过上界（[`bound_error_text`]、
/// [`MAX_LOCATION_BYTES`]），不论是哪条路径构造的。
fn result_with_error(
    task: &AssignTask,
    status: TaskStatus,
    kind: ErrorKind,
    message: String,
    location: String,
) -> TaskResult {
    TaskResult {
        task_id: task.task_id.clone(),
        attempt: task.attempt,
        status: status.into(),
        outputs_json: String::new(),
        error: Some(Box::new(TaskError {
            kind: kind.into(),
            message: bound_error_text(message),
            location: truncate_at_boundary(location, MAX_LOCATION_BYTES),
        })),
        ..Default::default()
    }
}

/// 不超过 `max` 字节、落在字符边界上的开头。
pub(crate) fn truncate_at_boundary(mut text: String, max: usize) -> String {
    if text.len() > max {
        let mut cut = max;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
    text
}

/// 失败文字超过 [`MAX_ERROR_TEXT_BYTES`] 时把中间省掉：开头和末尾各留一半（落在字符边界上），中间写明省掉了多少字节。
/// 失败结果在没收到 Ack 之前每次重连都重发，太大的会被控制面拒绝（一条消息的上限，#674）；节点抛出一条几十 MiB 文字的
/// 异常，不加这一道就能让这台 Agent 被卡住。
pub fn bound_error_text(text: String) -> String {
    if text.len() <= MAX_ERROR_TEXT_BYTES {
        return text;
    }
    let keep = MAX_ERROR_TEXT_BYTES / 2;
    let mut head = keep;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - keep;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!(
        "{}\n\n…（失败的文字有 {} 字节，超过 {MAX_ERROR_TEXT_BYTES} 字节：中间 {} 字节没有保留）…\n\n{}",
        &text[..head],
        text.len(),
        tail - head,
        &text[tail..]
    )
}

/// 给结果打上任务结束这一刻的 Agent 时间与单调时钟读数（ADR 0018）：控制面据此记下结束时的时钟偏差。
/// 在结果交出去之前调用一次；结果在断线期间排队、重发时仍是这一刻的值。
pub fn stamp_end(mut result: TaskResult) -> TaskResult {
    let end = clock::Reading::now();
    result.agent_time_unix_ms = end.agent_time_ms;
    result.monotonic_ms = end.monotonic_ms;
    result
}

/// 任务 ID（和运行 ID）用作目录名，只允许安全字符。
fn valid_task_id(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// 执行器的 Agent 级设置：对每个任务都一样。
pub struct Settings<'a> {
    /// 任务工作目录的根（每个任务一个子目录）。
    pub work_root: &'a Path,
    /// 后台进程记录目录的根（每个运行一个子目录，`SFLY_PROCS`）。
    pub procs_root: &'a Path,
    /// 超时后从优雅终止到强制杀掉进程树的宽限期。
    pub grace: Duration,
    /// 只在测试中使用：转发器每秒最多处理多少字节的标准输出 / 标准错误（0 = 不限制）。
    pub log_forward_rate: u64,
    /// Agent 的本地 socket（`SFLY_AGENT_SOCKET`）。
    pub agent_socket: &'a Path,
}

/// 准备工作目录并启动执行器子进程；启动失败时直接给出结果。
/// 返回的 [`Running`] 用 [`Running::wait`] 等待结果（不会返回错误：所有失败都转成 TaskResult）。
pub async fn start(
    venv: &SharedVenv,
    settings: &Settings<'_>,
    task: &AssignTask,
    entry: &str,
    telemetry: &Telemetry,
) -> Result<Running, TaskResult> {
    if !valid_task_id(&task.task_id) {
        return Err(failure(
            task,
            ErrorKind::ConfigError,
            format!("非法的任务 ID：{:?}", task.task_id),
        ));
    }
    let inputs: Value = match serde_json::from_str(&task.inputs_json) {
        Ok(value @ Value::Object(_)) => value,
        _ => {
            return Err(failure(
                task,
                ErrorKind::ConfigError,
                "任务输入不是 JSON 对象",
            ));
        }
    };
    let dir = settings.work_root.join(&task.task_id);
    if let Err(error) = prepare_dir(&dir, task, entry, inputs).await {
        return Err(failure(
            task,
            ErrorKind::EnvError,
            format!("准备工作目录 {} 失败：{error}", dir.display()),
        ));
    }
    // 运行 ID 由控制面生成，正常总能用作目录名；不能时不设置 SFLY_PROCS，SDK 退回默认位置。
    let procs = valid_task_id(&task.run_id).then(|| settings.procs_root.join(&task.run_id));
    spawn_process(venv, &dir, procs.as_deref(), task, telemetry, settings)
}

async fn prepare_dir(
    dir: &Path,
    task: &AssignTask,
    entry: &str,
    inputs: Value,
) -> std::io::Result<()> {
    if tokio::fs::try_exists(dir).await? {
        tokio::fs::remove_dir_all(dir).await?;
    }
    tokio::fs::create_dir_all(dir.join("artifacts")).await?;
    let spec = json!({
        "task_id": task.task_id,
        "attempt": task.attempt,
        "run_id": task.run_id,
        "node_id": task.node_id,
        "package": task.package,
        "package_version": task.package_version,
        "node": task.node,
        "entry": entry,
        "inputs": inputs,
        "timeout_seconds": task.timeout_seconds,
    });
    tokio::fs::write(dir.join("task.json"), spec.to_string()).await
}

struct Paths {
    output: PathBuf,
    /// 取消标记文件（`SFLY_CANCEL`）：存在时 `ctx.cancelled()` 为 true。
    cancel: PathBuf,
    artifacts: PathBuf,
}

/// 任务的取消信号：None 表示没有；`Some(false)` 优雅取消，**也是超时进入收尾时间**（`run_task` 在超时时通过
/// `Ledger::cancel` 发一次，让正在进行的能力调用放弃；只有能力调用和 `Running::time_out` 读它，任务的结局不看它）；
/// `Some(true)` 强制取消（也是控制面放弃任务时）。
pub type CancelSignal = watch::Receiver<Option<bool>>;

/// 正在运行的执行器子进程。
pub struct Running {
    process: ProcessTree,
    paths: Paths,
    task: AssignTask,
    /// 日志与进度转发。
    pump: Pump,
    grace: Duration,
}

fn spawn_process(
    venv: &SharedVenv,
    dir: &Path,
    procs: Option<&Path>,
    task: &AssignTask,
    telemetry: &Telemetry,
    settings: &Settings<'_>,
) -> Result<Running, TaskResult> {
    let (grace, log_forward_rate) = (settings.grace, settings.log_forward_rate);
    let paths = Paths {
        output: dir.join("output.json"),
        cancel: dir.join("cancel"),
        artifacts: dir.join("artifacts"),
    };

    // 事件管道在执行器启动之前就绪（读端已打开）：SDK 按路径打开写端时不会阻塞或失败。
    let events_path = dir.join("events.fifo");
    let events = match EventsPipe::create(&events_path) {
        Ok(events) => events,
        Err(error) => {
            return Err(failure(
                task,
                ErrorKind::EnvError,
                format!("创建事件管道 {} 失败：{error}", events_path.display()),
            ));
        }
    };

    let mut command = venv.python_command();
    command
        // -u：标准输出 / 标准错误不缓冲，日志实时到达。
        .args(["-u", "-m", "sfly.runner"])
        .current_dir(dir)
        .env("SFLY_TASK", dir.join("task.json"))
        .env("SFLY_OUTPUT", &paths.output)
        .env("SFLY_ARTIFACTS", &paths.artifacts)
        .env("SFLY_EVENTS", &events_path)
        .env("SFLY_CANCEL", &paths.cancel)
        .env("SFLY_AGENT_SOCKET", settings.agent_socket)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !task.artifact_upload_url.is_empty() {
        command.env("SFLY_ARTIFACTS_URL", &task.artifact_upload_url);
    }
    // 任务凭据（#492）：只放进执行器的环境变量，不写 task.json、不写日志。
    if !task.task_token.is_empty() {
        command.env("SFLY_TASK_TOKEN", &task.task_token);
    }
    // 产物合计的上限：节点在保存时就知道，不用等任务结束、传了很多之后才被拒绝（#477）。
    if task.artifact_limit_bytes > 0 {
        command.env(
            "SFLY_ARTIFACT_LIMIT_BYTES",
            task.artifact_limit_bytes.to_string(),
        );
    }
    if let Some(procs) = procs {
        command.env("SFLY_PROCS", procs);
    }

    // 每个任务是一棵进程树，超时、取消时整体终止。
    // 登记取消标记：Agent 退出时也和取消一样先写它再终止（process_tree::terminate_all）。
    match ProcessTree::spawn_for_task(
        &mut command,
        paths.cancel.clone(),
        task.task_id.clone(),
        task.attempt,
    ) {
        Ok(mut process) => {
            let (Some(stdout), Some(stderr)) = process.take_output_pipes() else {
                unreachable!("stdout and stderr are piped");
            };
            // 执行器已启动：控制面收到 TaskStarted 后把任务记为 running（超时也从这时开始算，见 wait）。
            // 先于日志进入同一个通道，控制面总是先看到 TaskStarted。
            let started = clock::Reading::now();
            telemetry.send(AgentMessage {
                // 带上这一刻的 Agent 时间与单调时钟读数：控制面据此记下任务开始时的时钟偏差（ADR 0018）。
                body: Some(agent_message::Body::Started(TaskStarted {
                    task_id: task.task_id.clone(),
                    attempt: task.attempt,
                    agent_time_unix_ms: started.agent_time_ms,
                    monotonic_ms: started.monotonic_ms,
                })),
            });
            let pump = Pump::start(
                task,
                stdout,
                stderr,
                events,
                dir.to_path_buf(),
                telemetry.clone(),
                log_forward_rate,
            );
            Ok(Running {
                process,
                paths,
                task: task.clone(),
                pump,
                grace,
            })
        }
        Err(error) => Err(failure(
            task,
            ErrorKind::EnvError,
            format!(
                "无法启动共享 venv 中的 Python（{}）：{error}",
                venv.python().display()
            ),
        )),
    }
}

impl Running {
    /// 任务的产物目录。
    pub fn artifacts_dir(&self) -> PathBuf {
        self.paths.artifacts.clone()
    }

    /// 等待执行器退出并读取结果。超过 `timeout_seconds`（0 表示不限制）时终止进程树，以 timeout 失败；
    /// 收到取消请求时先写取消标记再终止进程树，以 cancelled 上报（[`Running::cancel`]）。
    ///
    /// `winding_down` 在超时进入收尾时间时调用一次：让这个任务正在进行的 Agent 能力调用放弃（和取消同一个口径），
    /// 不影响任务的结局（[`Running::time_out`]）。
    pub async fn wait(
        mut self,
        mut cancel: CancelSignal,
        winding_down: impl FnOnce(),
    ) -> TaskResult {
        let seconds = self.task.timeout_seconds;
        let deadline = (seconds > 0)
            .then(|| tokio::time::Instant::now() + Duration::from_secs(seconds.into()));
        let mut cancellable = true;
        let status = loop {
            let requested = *cancel.borrow_and_update();
            if let Some(force) = requested {
                return self.cancel(force, cancel).await;
            }
            tokio::select! {
                status = self.process.wait() => break status,
                () = sleep_until(deadline) => {
                    return self.time_out(seconds, cancel, winding_down).await;
                }
                changed = cancel.changed(), if cancellable => cancellable = changed.is_ok(),
            }
        };
        // 日志和最后一次进度先于结果发出。标准错误尾部取自 Agent 内存，不读 stderr.log：
        // 磁盘写满时副本可能是空的（#70）。
        let stderr = self.pump.finish().await;
        let task = &self.task;
        let paths = &self.paths;
        let status = match status {
            Ok(status) => status,
            Err(error) => {
                return failure(
                    task,
                    ErrorKind::NodeError,
                    format!("等待执行器失败：{error}"),
                );
            }
        };

        let bytes = read_output(&paths.output).await;
        if let Some(bytes) = bytes.as_ref().filter(|b| b.len() > MAX_OUTPUT_FILE_BYTES) {
            return failure(
                task,
                ErrorKind::NodeError,
                format!(
                    "执行器写出的 output.json 超过 {MAX_OUTPUT_FILE_BYTES} 字节（至少 {} 字节），没有读：异常的类型、\
                     出错的位置、堆栈都看不到。新版本的 SDK 写失败结果之前自己限长，升级节点包用的 SDK 就能看到；\
                     完整的堆栈在任务日志的标准错误里。下面是标准错误的最后一段：\n\n{}",
                    bytes.len(),
                    String::from_utf8_lossy(&stderr).trim_end()
                ),
            );
        }
        let output = bytes.and_then(|bytes| serde_json::from_slice::<Output>(&bytes).ok());
        match output {
            Some(Output::Success { outputs }) if status.success() => success(task, &outputs),
            Some(Output::Failed { error }) => {
                let kind = error.error_kind();
                let location = error.location.clone().unwrap_or_default();
                let mut message = if error.traceback.is_empty() {
                    error.message
                } else {
                    format!("{}\n\n{}", error.message, error.traceback.trim_end())
                };
                // 旧版本的 SDK 不限长：太长要在这里把中间省掉了，写一句能照着做的话（放在末尾，省掉的是中间，它留得下来）。
                if message.len() > MAX_ERROR_TEXT_BYTES {
                    message.push_str(OLDER_SDK_ADVICE);
                }
                failure_at(task, kind, message, location)
            }
            _ => failure(
                task,
                ErrorKind::NodeError,
                format!(
                    "执行器异常退出（{status}），没有写出结果\n\n{}",
                    String::from_utf8_lossy(&stderr).trim_end()
                ),
            ),
        }
    }
}

/// 读执行器写的 `output.json`，最多读 [`MAX_OUTPUT_FILE_BYTES`] 加一个字节：返回的比上限长就是文件超过了上限。
/// 读不了（文件不存在、读出错）是 None。
async fn read_output(path: &Path) -> Option<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(path).await.ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_OUTPUT_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    Some(bytes)
}

/// 写取消标记：节点里 `ctx.cancelled()` 之后为真。取消和超时进入收尾时间时都先写它：
/// 节点在 `finally` 里清理时靠它知道「平台留给收尾的时间不多了」。
async fn write_cancel_marker(path: &Path) {
    if let Err(error) = tokio::fs::write(path, b"").await {
        eprintln!("cannot write cancel marker {}: {error}", path.display());
    }
}

/// 到 deadline 为止；没有 deadline 时永远不返回。
async fn sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

impl Running {
    /// 取消任务（docs/SEMANTICS.md §3.4）：先写取消标记，再优雅终止进程树，宽限期过后强制杀掉；
    /// 强制取消（或优雅终止期间又收到强制取消）时立即杀掉。
    async fn cancel(mut self, force: bool, mut cancel: CancelSignal) -> TaskResult {
        write_cancel_marker(&self.paths.cancel).await;
        let graceful = if force {
            None
        } else {
            let escalate = async {
                if cancel.wait_for(|c| *c == Some(true)).await.is_err() {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                status = self.process.terminate(self.grace) => Some(status),
                () = escalate => None,
            }
        };
        let terminated = graceful.is_some();
        let status = match graceful {
            Some(status) => status,
            None => {
                self.process.kill();
                self.process.wait().await
            }
        };
        let how = match (terminated, status) {
            (_, Err(error)) => format!("终止进程树时出错：{error}"),
            (true, Ok(_)) => "已终止进程树".to_string(),
            (false, Ok(_)) => "已强制杀掉进程树".to_string(),
        };
        self.pump.finish().await;
        result_with_error(
            &self.task,
            TaskStatus::Cancelled,
            ErrorKind::Unspecified,
            format!("任务已取消，{how}"),
            String::new(),
        )
    }

    /// 超时（docs/SEMANTICS.md §3.3）：和取消一样先写取消标记，节点进入收尾时间（宽限期）时
    /// `ctx.cancelled()` 就是真的，这个任务正在进行的 Agent 能力调用也在这一刻放弃（`winding_down`：给任务的
    /// 取消信号发一次优雅取消，只有调用和这里看它）；收尾时间里收到强制取消立即杀掉进程树，不等收尾时间用完。
    /// 任务的结局都不受影响，仍然记成超时，不是取消：结局由先发生的原因决定，控制面按运行是否已经取消记任务的状态。
    async fn time_out(
        mut self,
        seconds: u32,
        mut cancel: CancelSignal,
        winding_down: impl FnOnce(),
    ) -> TaskResult {
        write_cancel_marker(&self.paths.cancel).await;
        winding_down();
        let escalate = async {
            if cancel.wait_for(|c| *c == Some(true)).await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        let graceful = tokio::select! {
            status = self.process.terminate(self.grace) => Some(status),
            () = escalate => None,
        };
        let killed = match graceful {
            Some(Ok(_)) => "已终止进程树".to_string(),
            Some(Err(error)) => format!("终止进程树时出错：{error}"),
            None => {
                self.process.kill();
                match self.process.wait().await {
                    Ok(_) => "收到强制取消，已强制杀掉进程树".to_string(),
                    Err(error) => format!("收到强制取消，终止进程树时出错：{error}"),
                }
            }
        };
        // 进程树被杀后管道关闭：把已经产生的日志和最后一次进度发完再报告超时。
        self.pump.finish().await;
        failure(
            &self.task,
            ErrorKind::Timeout,
            format!("任务执行超过 {seconds} 秒，{killed}"),
        )
    }
}

#[cfg(test)]
mod bound_tests {
    use prost::Message as _;

    use super::*;

    fn task() -> AssignTask {
        AssignTask {
            task_id: "t".into(),
            attempt: 1,
            ..Default::default()
        }
    }

    #[test]
    fn error_text_that_fits_is_unchanged() {
        let exactly = "e".repeat(MAX_ERROR_TEXT_BYTES);
        assert_eq!(bound_error_text(exactly.clone()), exactly);
        assert_eq!(bound_error_text(String::new()), "");
    }

    #[test]
    fn long_error_text_keeps_the_start_and_the_end_and_says_how_much_was_left_out() {
        let text = format!(
            "ValueError: 开头的消息{}堆栈最里面的一帧",
            "中".repeat(MAX_ERROR_TEXT_BYTES)
        );
        let total = text.len();
        let bounded = bound_error_text(text);
        assert!(bounded.starts_with("ValueError: 开头的消息"));
        assert!(bounded.ends_with("堆栈最里面的一帧"));
        assert!(
            bounded.len() < MAX_ERROR_TEXT_BYTES + 300,
            "{} 字节",
            bounded.len()
        );
        assert!(
            bounded.contains(&format!("失败的文字有 {total} 字节")),
            "{}",
            &bounded[bounded.len() / 2 - 100..bounded.len() / 2 + 100]
        );
        // 3 字节的字符：省掉的部分两端都落在字符边界上（String 本身保证合法，这里看写出的数和实际一致）
        let omitted: usize = bounded
            .split("中间 ")
            .nth(1)
            .and_then(|rest| rest.split(' ').next())
            .and_then(|n| n.parse().ok())
            .expect("写明了省掉多少字节");
        // 留下的（开头加末尾）是上限那么多字节，落在字符边界上最多差几个字节
        let kept = total - omitted;
        assert!(
            (MAX_ERROR_TEXT_BYTES - 8..=MAX_ERROR_TEXT_BYTES).contains(&kept),
            "留下 {kept} 字节"
        );
    }

    /// 多字节的文字：字符数在上限之下、字节数超过上限的也要截（按字节算，不是按字符数），整段仍是合法的文字。
    #[test]
    fn a_multibyte_text_is_bounded_by_bytes_not_by_characters() {
        let characters = MAX_ERROR_TEXT_BYTES / 2;
        let text = "中".repeat(characters);
        assert!(text.chars().count() < MAX_ERROR_TEXT_BYTES);
        assert!(text.len() > MAX_ERROR_TEXT_BYTES);
        let bounded = bound_error_text(text);
        assert!(
            bounded.len() < MAX_ERROR_TEXT_BYTES + 300,
            "{}",
            bounded.len()
        );
        assert!(bounded.starts_with("中中中") && bounded.ends_with("中中中"));
    }

    #[test]
    fn every_failure_result_is_bounded_whatever_built_it() {
        let result = failure_at(
            &task(),
            ErrorKind::NodeError,
            "m".repeat(5 * MAX_ERROR_TEXT_BYTES),
            "位".repeat(5000),
        );
        assert!(result.encoded_len() < MAX_ERROR_TEXT_BYTES + 4000);
        let error = result.error.expect("失败带着原因");
        assert!(error.message.len() < MAX_ERROR_TEXT_BYTES + 300);
        assert!(error.location.len() <= MAX_LOCATION_BYTES);
    }

    /// 读 output.json 最多读上限加一个字节：文件再大也不全读进内存；返回的比上限长，就是文件超过了上限。
    #[tokio::test]
    async fn output_json_is_read_at_most_one_byte_past_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("big.json");
        std::fs::write(&big, vec![b'x'; MAX_OUTPUT_FILE_BYTES + 5000]).unwrap();
        assert_eq!(
            read_output(&big).await.unwrap().len(),
            MAX_OUTPUT_FILE_BYTES + 1
        );
        let exact = dir.path().join("exact.json");
        std::fs::write(&exact, vec![b'x'; MAX_OUTPUT_FILE_BYTES]).unwrap();
        assert_eq!(
            read_output(&exact).await.unwrap().len(),
            MAX_OUTPUT_FILE_BYTES
        );
        assert!(
            read_output(&dir.path().join("missing.json"))
                .await
                .is_none()
        );
    }

    #[test]
    fn outputs_over_one_megabyte_are_a_node_error_with_the_control_planes_words() {
        // 序列化之后正好 1 MiB 的收下，多一个字节的判失败
        let fits = Value::String("x".repeat(MAX_OUTPUT_BYTES - 2));
        let ok = success(&task(), &fits);
        assert_eq!(ok.status(), TaskStatus::Success);
        assert_eq!(ok.outputs_json.len(), MAX_OUTPUT_BYTES);

        let too_big = Value::String("x".repeat(MAX_OUTPUT_BYTES - 1));
        let failed = success(&task(), &too_big);
        assert_eq!(failed.status(), TaskStatus::Failed);
        assert_eq!(failed.outputs_json, "");
        let error = failed.error.expect("失败带着原因");
        assert_eq!(error.kind(), ErrorKind::NodeError);
        // 和 apps/server/src/engine/output-limit.ts 同一句话
        assert_eq!(
            error.message,
            format!("节点输出超过 1 MB 上限（{} 字节）", MAX_OUTPUT_BYTES + 1)
        );
    }

    /// 带错误的结果只有一个构造的地方：失败和取消的文字、位置都过上界，不论是哪条路径构造的（#723）。
    #[test]
    fn every_result_with_an_error_is_bounded_whatever_its_status() {
        let huge = "中".repeat(MAX_ERROR_TEXT_BYTES);
        let place = "位".repeat(5_000);
        for status in [TaskStatus::Failed, TaskStatus::Cancelled] {
            let result = result_with_error(
                &task(),
                status,
                ErrorKind::NodeError,
                huge.clone(),
                place.clone(),
            );
            assert_eq!(result.status(), status);
            let error = result.error.expect("带着错误");
            assert!(
                error.message.len() < MAX_ERROR_TEXT_BYTES + 300,
                "{status:?}"
            );
            assert!(error.message.contains("失败的文字有"));
            assert!(error.location.len() <= MAX_LOCATION_BYTES, "{status:?}");
        }
        // 取消、失败、超时、执行器出错：这几个公开的构造函数都经过它
        assert!(
            failure(&task(), ErrorKind::Timeout, huge.clone())
                .error
                .unwrap()
                .message
                .len()
                < MAX_ERROR_TEXT_BYTES + 300
        );
    }
}
