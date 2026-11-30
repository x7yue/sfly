//! 测试支撑：可编程的假控制面（真实 tonic gRPC 服务端，监听随机端口）、
//! 启动真实 Agent 二进制、准备装好桩节点包的共享 venv。
#![allow(dead_code)] // 各测试文件只用到其中一部分。

pub mod calls;
pub mod mirror;
pub mod packages;
pub mod tickets;

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use prost::Message as _;
use sfly_agent::proto::agent_gateway_server::{AgentGateway, AgentGatewayServer};
use sfly_agent::proto::{
    Ack, AgentMessage, AgentUpdate, AssignTask, Hello, InstallState, InstallStatus, LogLevel,
    LogLine, ServerMessage, TaskAction, TaskDisposition, TaskResult, Welcome, agent_message,
    server_message,
};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tokio_stream::{Stream, StreamExt};
use tonic::{Request, Response, Status, Streaming};

/// 等待条件成立的默认超时。
pub const WAIT: Duration = Duration::from_secs(20);

/// 613 天（毫秒）：发现问题时 Agent 时间与控制面时间的差（#167）。
pub const DAYS_613_MS: i64 = 613 * 24 * 3600 * 1000;

/// 测试进程读到的系统时间（Unix 毫秒）：没有拨动时 Agent 时间与它一致。
pub fn system_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// Agent 进程到目前为止的峰值常驻内存（`/proc/<pid>/status` 的 VmHWM）。
pub fn peak_rss_bytes(pid: u32) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let kib: u64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().strip_suffix("kB"))
        .and_then(|v| v.trim().parse().ok())
        .expect("VmHWM");
    kib * 1024
}

/// 等到 `check` 成立（看的是假控制面收不到的东西，例如文件；消息用 [`FakeControlPlane::wait_for`]）。
pub async fn wait_until(what: &str, check: impl Fn() -> bool) {
    wait_until_within(what, WAIT, check).await;
}

/// 同 [`wait_until`]，超时用 `timeout`（准备环境这类本来就慢的事）。测试里等条件都经它，不自己 sleep 轮询。
#[allow(clippy::disallowed_methods)] // 等待辅助本身要隔一段时间再看
pub async fn wait_until_within(what: &str, timeout: Duration, check: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + timeout;
    while !check() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 进程是否还活着（僵尸进程算已经结束）。
pub fn alive(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        // 第三个字段是状态；命令名在括号里，可能有空格，从最后一个 ')' 之后取。
        Ok(stat) => !stat
            .rsplit_once(')')
            .is_some_and(|(_, rest)| rest.trim_start().starts_with(['Z', 'X'])),
        Err(_) => false,
    }
}

/// 等到这些进程都结束。
pub async fn assert_all_gone(pids: &[u32]) {
    wait_until(&format!("进程 {pids:?} 都结束"), || {
        !pids.iter().any(|&p| alive(p))
    })
    .await;
}

/// 等到 `path` 有内容（还不存在、还是空的都算没有），返回内容。
pub async fn wait_for_file(path: &Path) -> String {
    let readable = || std::fs::read_to_string(path).is_ok_and(|text| !text.is_empty());
    wait_until(&format!("{} 有内容", path.display()), readable).await;
    std::fs::read_to_string(path).expect("刚读到过的文件")
}

/// 等到 `path` 存在（文件或目录，可以是空的）。
pub async fn wait_for_path(path: &Path) {
    wait_until(&format!("{} 出现", path.display()), || path.exists()).await;
}

/// 任务被取消、超时或被停止子流程节点停止（节点里收到 `Cancelled`）时的日志：正常终止不是节点出错，
/// 没有 WARN 和 ERROR 级的行、没有堆栈，只有一行 INFO 记录写明被终止。
pub fn assert_quiet_termination(logs: &[LogLine]) {
    let texts: Vec<_> = logs.iter().map(|l| (l.level(), l.text.as_str())).collect();
    // 被终止已经由任务状态（已停止、已取消、超时）表达，日志里不留需要处理的问题：不是 WARN，更不是 ERROR。
    assert!(
        logs.iter()
            .all(|l| !matches!(l.level(), LogLevel::Warn | LogLevel::Error)),
        "被终止的任务不写 WARN 和 ERROR 级的行：{texts:?}"
    );
    assert!(
        logs.iter().all(|l| !l.text.contains("Traceback")),
        "被终止的任务不写堆栈：{texts:?}"
    );
    let terminated: Vec<_> = logs
        .iter()
        .filter(|l| l.text.contains("被终止"))
        .map(|l| l.level())
        .collect();
    assert_eq!(terminated, vec![LogLevel::Info], "{texts:?}");
}

/// 这个测试进程里假控制面用过的端口（关掉的也算）。
fn used_ports() -> std::sync::MutexGuard<'static, HashSet<u16>> {
    static USED: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();
    USED.get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 这个端口是不是这个测试进程里某个假控制面用过的（关掉的也算）。
pub fn port_was_used_by_a_fake_control_plane(port: u16) -> bool {
    used_ports().contains(&port)
}

/// 占住一个本机端口：绑定在 127.0.0.1、不监听，留着返回的 socket 就一直占着（#832）。连它的得到「连接被拒绝」；
/// 没设 `SO_REUSEADDR`，别的 socket 都绑不了它，系统分端口（`listen(0)`、发起连接）时也跳过它。要一个「连不上的端口」时
/// 留着它；要模拟控制面过一会儿才上线时交给 [`FakeControlPlane::start_reserved`]，在同一个 socket 上监听，中间不空出来。
/// 先绑定再放掉、过后才用的端口，中间可能被别的测试或 Agent 拿去监听。
pub fn reserve_port() -> tokio::net::TcpSocket {
    let socket = tokio::net::TcpSocket::new_v4().expect("create a socket");
    socket
        .bind(([127, 0, 0, 1], 0).into())
        .expect("bind a port to reserve");
    used_ports().insert(socket.local_addr().unwrap().port());
    socket
}

/// 挑一个随机端口，跳过 `used` 里已有的：`bind` 每次绑定一个新的随机端口，返回端口和监听器；撞上用过的就放掉重绑，
/// 挑到的记进 `used`。
///
/// 为什么不让系统随便给：假控制面关掉之后，测试常常等一会儿在同一个端口上再起一个（模拟控制面下线又恢复），
/// Agent 在这期间每隔一阵重连。同一个测试进程里的测试并行跑，别的测试起假控制面时系统可能把这个刚空出来的端口
/// 给了它（CI 里出现过：#718），Agent 就连上了别人的假控制面——握手成功、被当成那边的会话，下线期间的指标和日志发给了
/// 不相干的测试；那边的 Agent 也被挤掉会话，两边轮流重连。用过的端口在整个进程里不再发给别的假控制面，
/// 只有显式 [`FakeControlPlane::start_on`] 才会重新绑它。
pub fn pick_unused_port<T>(
    used: &mut HashSet<u16>,
    mut bind: impl FnMut() -> std::io::Result<(u16, T)>,
) -> std::io::Result<(u16, T)> {
    // 用过的端口总共也就几十个，一千次里挑不出没用过的，说明 bind 给的不是随机端口。
    for _ in 0..1000 {
        let (port, listener) = bind()?;
        if used.insert(port) {
            return Ok((port, listener));
        }
    }
    Err(std::io::Error::other(
        "1000 次都撞上这个进程里用过的端口：bind 给的不像是随机端口",
    ))
}

/// 收到的一条消息：第几个会话（从 0 开始）+ 消息本身。
#[derive(Debug, Clone)]
pub struct Received {
    pub session: usize,
    pub message: AgentMessage,
    /// 假控制面收到这条消息的时间。
    pub at: tokio::time::Instant,
}

#[derive(Default)]
struct State {
    received: Mutex<Vec<Received>>,
    sessions: AtomicUsize,
    /// 当前会话的出站通道；置空即结束当前会话的响应流。
    current: Mutex<Option<mpsc::Sender<Result<ServerMessage, Status>>>>,
    /// 是否对 TaskResult 回 Ack（默认是）。
    no_ack: AtomicBool,
    /// Welcome 中要放弃的任务（其余 Hello.running_tasks 一律继续）。
    abandon: Mutex<HashSet<String>>,
    /// Welcome 中的心跳间隔（毫秒，0 = Agent 默认值）。
    heartbeat_interval_ms: AtomicU32,
    /// Welcome 中的 SDK 运行时 wheel（下载地址, sha256）。
    sdk_wheel: Mutex<(String, String)>,
    /// Welcome 中的镜像（PyPI 镜像, GitHub Release 镜像）。
    mirrors: Mutex<(String, String)>,
    /// Welcome 中的控制面包索引（空串 = 旧版本控制面不带这个字段）。
    package_index_url: Mutex<String>,
    /// Welcome 中的目标 Agent 版本（空串 = 与 Hello.agent_version 相同，即版本一致）。
    target_version: Mutex<String>,
    /// Welcome 中目标版本的 Agent 二进制（下载地址, sha256）。
    agent_binary: Mutex<(String, String)>,
    /// 这些会话（序号从 0 开始）里的 Hello 不回 Welcome，直接结束会话（握手失败）。
    reject_sessions: Mutex<HashSet<usize>>,
    /// 这些会话（序号从 0 开始）里 Hello 回了 Welcome 之后马上结束会话（握手成功、马上被断开）。
    end_after_welcome: Mutex<HashSet<usize>>,
    /// 收到的一条消息编码之后超过这么多字节（0 = 不限）：这一条不记，会话以 `resource_exhausted` 结束，
    /// 状态说明和真实控制面的网关一样（`message size <大小> is larger than configured readMaxBytes <上限>`，#674）。
    message_limit: AtomicUsize,
    /// 非空时每个新会话都以这个 gRPC 状态被拒绝（和真的控制面认证失败一样：流一打开就是错误，不读 Hello）。
    /// 被拒绝的连接不占会话序号，也不记进 `received`。
    reject_status: Mutex<Option<(tonic::Code, String)>>,
    /// 被拒绝的每次连接的时间（[`FakeControlPlane::rejection_times`]）。
    rejections: Mutex<Vec<tokio::time::Instant>>,
    /// Welcome 中 Agent 所在的项目（空串 = 默认的 [`tickets::PROJECT`]）。
    project: Mutex<String>,
    /// Welcome 不带项目（#504 之前的控制面）。
    omit_project: AtomicBool,
}

/// 假控制面：记录收到的全部 AgentMessage，对 Hello 回复 Welcome，对 TaskResult 回复 Ack；
/// 可以向当前会话推送消息、主动结束会话。
pub struct FakeControlPlane {
    pub url: String,
    pub port: u16,
    state: Arc<State>,
    shutdown: Option<oneshot::Sender<()>>,
}

impl FakeControlPlane {
    /// 在一个随机端口上启动，端口不是这个测试进程里任何假控制面用过的（见 [`pick_unused_port`]）。
    pub async fn start() -> Self {
        let (_, listener) = pick_unused_port(&mut used_ports(), || {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
            Ok((listener.local_addr()?.port(), listener))
        })
        .expect("bind a port for the fake control plane");
        listener.set_nonblocking(true).unwrap();
        Self::serve(TcpListener::from_std(listener).unwrap())
    }

    /// 在指定端口上启动（先 [`FakeControlPlane::start`] 起一个、记下 `port`、关掉，再在同一端口上起一个，就是模拟控制面下线又恢复）。
    /// 端口还被刚关掉的上一个假控制面占着时（关闭是异步的），等它释放。
    pub async fn start_on(port: u16) -> Self {
        let deadline = tokio::time::Instant::now() + WAIT;
        let listener = loop {
            match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => break listener,
                Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "port {port} still in use"
                    );
                    #[allow(clippy::disallowed_methods)]
                    // 假的控制面：端口还被上一个占着时隔一会儿再试
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(error) => panic!("bind 127.0.0.1:{port}: {error}"),
            }
        };
        used_ports().insert(listener.local_addr().unwrap().port());
        Self::serve(listener)
    }

    /// 在 [`reserve_port`] 占着的端口上启动（控制面过一会儿才上线）。
    pub fn start_reserved(socket: tokio::net::TcpSocket) -> Self {
        Self::serve(socket.listen(1024).expect("listen on the reserved port"))
    }

    fn serve(listener: TcpListener) -> Self {
        let addr: SocketAddr = listener.local_addr().unwrap();
        let state = Arc::new(State::default());
        let service = Gateway {
            state: state.clone(),
        };
        let (tx, rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            tonic::transport::Server::builder()
                .add_service(AgentGatewayServer::new(service))
                .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async {
                    let _ = rx.await;
                })
                .await
                .unwrap();
        });
        Self {
            url: format!("http://{addr}"),
            port: addr.port(),
            state,
            shutdown: Some(tx),
        }
    }

    pub fn received(&self) -> Vec<AgentMessage> {
        self.received_with_session()
            .into_iter()
            .map(|r| r.message)
            .collect()
    }

    pub fn received_with_session(&self) -> Vec<Received> {
        self.state.received.lock().unwrap().clone()
    }

    /// 某个任务已收到的全部日志行（按到达顺序）。
    pub fn task_logs(&self, task_id: &str) -> Vec<LogLine> {
        self.received()
            .into_iter()
            .filter_map(|m| match m.body {
                Some(agent_message::Body::Logs(batch)) if batch.task_id == task_id => {
                    Some(batch.lines)
                }
                _ => None,
            })
            .flatten()
            .collect()
    }

    /// 等到 `pick` 在已收到的消息中找到结果。
    pub async fn wait_for<T>(&self, what: &str, pick: impl Fn(&[Received]) -> Option<T>) -> T {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            if let Some(found) = pick(&self.received_with_session()) {
                return found;
            }
            if tokio::time::Instant::now() > deadline {
                panic!(
                    "timed out waiting for {what}; received: {:#?}",
                    self.received()
                );
            }
            #[allow(clippy::disallowed_methods)] // 等待辅助本身要隔一段时间再看
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// 第 `n` 个 Hello（从 0 开始）。
    pub async fn hello(&self, n: usize) -> Hello {
        self.wait_for(&format!("hello #{n}"), |all| {
            all.iter()
                .filter_map(|r| match &r.message.body {
                    Some(agent_message::Body::Hello(h)) => Some(h.clone()),
                    _ => None,
                })
                .nth(n)
        })
        .await
    }

    /// 某个任务的第一条 TaskResult，以及它所在的会话。
    pub async fn result(&self, task_id: &str) -> (TaskResult, usize) {
        self.wait_for(&format!("result of {task_id}"), |all| {
            all.iter().find_map(|r| match &r.message.body {
                Some(agent_message::Body::Result(res)) if res.task_id == task_id => {
                    Some((res.clone(), r.session))
                }
                _ => None,
            })
        })
        .await
    }

    /// 某个任务的第一条 TaskResult，以及它在全部已收消息中的位置（用于判断先后）。
    pub async fn result_at(&self, task_id: &str) -> (TaskResult, usize) {
        self.wait_for(&format!("result of {task_id}"), |all| {
            all.iter()
                .enumerate()
                .find_map(|(i, r)| match &r.message.body {
                    Some(agent_message::Body::Result(res)) if res.task_id == task_id => {
                        Some((res.clone(), i))
                    }
                    _ => None,
                })
        })
        .await
    }

    /// 已收到的全部 InstallStatus（按到达顺序）。
    pub fn installs(&self) -> Vec<InstallStatus> {
        self.received()
            .into_iter()
            .filter_map(|m| match m.body {
                Some(agent_message::Body::Install(s)) => Some(s),
                _ => None,
            })
            .collect()
    }

    /// 等到某个包版本的某个安装状态，返回它和它在全部已收消息中的位置。
    pub async fn install_status(
        &self,
        package: &str,
        version: &str,
        state: InstallState,
    ) -> (InstallStatus, usize) {
        self.wait_for(&format!("install {package}@{version} {state:?}"), |all| {
            all.iter()
                .enumerate()
                .find_map(|(i, r)| match &r.message.body {
                    Some(agent_message::Body::Install(s))
                        if s.package == package && s.version == version && s.state() == state =>
                    {
                        Some((s.clone(), i))
                    }
                    _ => None,
                })
        })
        .await
    }

    /// 向当前会话推送一条消息。
    pub async fn send(&self, body: server_message::Body) {
        let tx = self
            .state
            .current
            .lock()
            .unwrap()
            .clone()
            .expect("no active session");
        tx.send(Ok(ServerMessage { body: Some(body) }))
            .await
            .expect("session closed");
    }

    pub async fn assign(&self, task: AssignTask) {
        self.send(server_message::Body::Assign(task)).await;
    }

    /// 结束当前会话的响应流（模拟控制面断开连接）。
    pub fn end_session(&self) {
        self.state.current.lock().unwrap().take();
    }

    /// 之后的 Welcome 让 Agent 放弃这个任务。
    pub fn abandon(&self, task_id: &str) {
        self.state
            .abandon
            .lock()
            .unwrap()
            .insert(task_id.to_string());
    }

    /// 之后的 Welcome 要求的心跳间隔。
    pub fn set_heartbeat_interval(&self, interval: Duration) {
        self.state
            .heartbeat_interval_ms
            .store(interval.as_millis() as u32, Ordering::SeqCst);
    }

    /// 之后的 Welcome 给出的 SDK 运行时 wheel（下载地址, sha256）。
    pub fn set_sdk_wheel(&self, url: &str, sha256: &str) {
        *self.state.sdk_wheel.lock().unwrap() = (url.to_string(), sha256.to_string());
    }

    /// 之后的 Welcome 里 Agent 所在的项目（能力端口的票据要是这个项目的，#504）。
    pub fn set_project(&self, project: &str) {
        *self.state.project.lock().unwrap() = project.to_string();
    }

    /// 之后的 Welcome 不带项目（#504 之前的控制面的样子）。
    pub fn omit_project(&self) {
        self.state.omit_project.store(true, Ordering::SeqCst);
    }

    /// 之后的 Welcome 下发的镜像（PyPI 镜像, GitHub Release 镜像；空串表示未配置）。
    pub fn set_mirrors(&self, pypi: &str, github_release: &str) {
        *self.state.mirrors.lock().unwrap() = (pypi.to_string(), github_release.to_string());
    }

    /// 之后的 Welcome 下发的控制面包索引（带末尾 `/`；空串表示没有，也就是旧版本控制面的 Welcome）。
    pub fn set_package_index(&self, url: &str) {
        *self.state.package_index_url.lock().unwrap() = url.to_string();
    }

    /// 之后的 Welcome 给出的目标 Agent 版本（控制面版本）；不设置时回给 Agent 它自己上报的版本。
    pub fn set_target_version(&self, version: &str) {
        *self.state.target_version.lock().unwrap() = version.to_string();
    }

    /// 之后的 Welcome 给出的目标版本 Agent 二进制（下载地址, sha256）。
    pub fn set_agent_binary(&self, url: &str, sha256: &str) {
        *self.state.agent_binary.lock().unwrap() = (url.to_string(), sha256.to_string());
    }

    /// 第 `sessions` 个会话（从 0 开始）里的 Hello 不回 Welcome、直接结束会话（连得上却握手失败）。
    /// 之后收到的消息编码之后超过 `bytes` 字节时：这一条不记，会话以 `resource_exhausted` 结束（0 = 不限）。
    pub fn set_message_limit(&self, bytes: usize) {
        self.state.message_limit.store(bytes, Ordering::SeqCst);
    }

    /// 这些会话（序号从 0 开始）里 Hello 回了 Welcome 之后马上结束会话：握手成功、马上被断开。
    pub fn end_sessions_after_welcome(&self, sessions: impl IntoIterator<Item = usize>) {
        self.state
            .end_after_welcome
            .lock()
            .unwrap()
            .extend(sessions);
    }

    pub fn reject_hellos_in(&self, sessions: impl IntoIterator<Item = usize>) {
        self.state.reject_sessions.lock().unwrap().extend(sessions);
    }

    /// 之后每个新连接都以 `code`（`Unauthenticated` 或 `PermissionDenied`）和说明 `message` 被拒绝，直到
    /// [`stop_rejecting`](Self::stop_rejecting)；再调用一次可以换成别的原因。
    pub fn reject_every_connection(&self, code: tonic::Code, message: &str) {
        *self.state.reject_status.lock().unwrap() = Some((code, message.to_string()));
    }

    /// 不再拒绝，之后的连接照常回 Welcome。
    pub fn stop_rejecting(&self) {
        *self.state.reject_status.lock().unwrap() = None;
    }

    /// 被拒绝的每次连接的时间（按到达顺序）。
    pub fn rejection_times(&self) -> Vec<tokio::time::Instant> {
        self.state.rejections.lock().unwrap().clone()
    }

    /// 等到一条带更新状态、且 `pick` 接受的 Heartbeat，返回其中的更新状态。
    pub async fn update_status(
        &self,
        what: &str,
        pick: impl Fn(&AgentUpdate) -> bool,
    ) -> AgentUpdate {
        self.wait_for(what, |all| {
            all.iter().find_map(|r| match &r.message.body {
                Some(agent_message::Body::Heartbeat(h)) => h.update.clone().filter(|u| pick(u)),
                _ => None,
            })
        })
        .await
    }

    /// 等 Agent 发来第一次心跳：它已经处理完 Welcome（记下了校验能力端口票据的公钥和项目，#504）、准备好了环境。
    pub async fn ready(&self) {
        self.wait_for("the first heartbeat", |all| {
            all.iter()
                .any(|r| matches!(r.message.body, Some(agent_message::Body::Heartbeat(_))))
                .then_some(())
        })
        .await;
    }

    /// 已收到的 Heartbeat（会话序号与到达时间）。
    pub fn heartbeats(&self) -> Vec<Received> {
        self.received_with_session()
            .into_iter()
            .filter(|r| matches!(r.message.body, Some(agent_message::Body::Heartbeat(_))))
            .collect()
    }

    /// 之后收到的 TaskResult 不再回 Ack。
    pub fn stop_acking(&self) {
        self.state.no_ack.store(true, Ordering::SeqCst);
    }

    /// 之后收到的 TaskResult 恢复回 Ack。
    pub fn start_acking(&self) {
        self.state.no_ack.store(false, Ordering::SeqCst);
    }
}

impl Drop for FakeControlPlane {
    fn drop(&mut self) {
        self.end_session();
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

struct Gateway {
    state: Arc<State>,
}

type ServerStream = Pin<Box<dyn Stream<Item = Result<ServerMessage, Status>> + Send>>;

#[tonic::async_trait]
impl AgentGateway for Gateway {
    type SessionStream = ServerStream;

    async fn session(
        &self,
        request: Request<Streaming<AgentMessage>>,
    ) -> Result<Response<Self::SessionStream>, Status> {
        let mut inbound = request.into_inner();
        let state = self.state.clone();
        let rejected = state.reject_status.lock().unwrap().clone();
        if let Some((code, message)) = rejected {
            state
                .rejections
                .lock()
                .unwrap()
                .push(tokio::time::Instant::now());
            return Err(Status::new(code, message));
        }
        let session = state.sessions.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel(16);
        *state.current.lock().unwrap() = Some(tx.clone());
        let tx = tx.downgrade();
        tokio::spawn(async move {
            while let Some(Ok(message)) = inbound.next().await {
                let limit = state.message_limit.load(Ordering::SeqCst);
                let size = message.encoded_len();
                if limit > 0 && size > limit {
                    if let Some(tx) = tx.upgrade() {
                        let _ = tx
                            .send(Err(Status::resource_exhausted(format!(
                                "message size {size} is larger than configured readMaxBytes {limit}"
                            ))))
                            .await;
                    }
                    state.current.lock().unwrap().take();
                    return;
                }
                if let Some(agent_message::Body::Hello(_)) = &message.body
                    && state.reject_sessions.lock().unwrap().contains(&session)
                {
                    state.received.lock().unwrap().push(Received {
                        session,
                        message,
                        at: tokio::time::Instant::now(),
                    });
                    state.current.lock().unwrap().take();
                    return;
                }
                let reply = match &message.body {
                    Some(agent_message::Body::Hello(hello)) => {
                        let abandon = state.abandon.lock().unwrap().clone();
                        let (sdk_wheel_url, sdk_wheel_sha256) =
                            state.sdk_wheel.lock().unwrap().clone();
                        let (pypi_mirror, github_release_mirror) =
                            state.mirrors.lock().unwrap().clone();
                        let package_index_url = state.package_index_url.lock().unwrap().clone();
                        let target_agent_version =
                            match state.target_version.lock().unwrap().clone() {
                                target if target.is_empty() => hello.agent_version.clone(),
                                target => target,
                            };
                        let (agent_binary_url, agent_binary_sha256) =
                            state.agent_binary.lock().unwrap().clone();
                        Some(server_message::Body::Welcome(Welcome {
                            dispositions: hello
                                .running_tasks
                                .iter()
                                .map(|t| TaskDisposition {
                                    task_id: t.task_id.clone(),
                                    attempt: t.attempt,
                                    action: if abandon.contains(&t.task_id) {
                                        TaskAction::Abandon
                                    } else {
                                        TaskAction::Continue
                                    }
                                    .into(),
                                })
                                .collect(),
                            heartbeat_interval_ms: state
                                .heartbeat_interval_ms
                                .load(Ordering::SeqCst),
                            sdk_wheel_url,
                            sdk_wheel_sha256,
                            pypi_mirror,
                            github_release_mirror,
                            target_agent_version,
                            agent_binary_url,
                            agent_binary_sha256,
                            package_index_url,
                            project: match state.project.lock().unwrap().clone() {
                                _ if state.omit_project.load(Ordering::SeqCst) => String::new(),
                                project if project.is_empty() => tickets::PROJECT.to_string(),
                                project => project,
                            },
                            peer_keys: vec![tickets::peer_key()],
                            server_time_ms: tickets::now_ms(),
                        }))
                    }
                    Some(agent_message::Body::Result(r))
                        if !state.no_ack.load(Ordering::SeqCst) =>
                    {
                        Some(server_message::Body::Ack(Ack {
                            task_id: r.task_id.clone(),
                            attempt: r.attempt,
                        }))
                    }
                    _ => None,
                };
                let is_hello = matches!(&message.body, Some(agent_message::Body::Hello(_)));
                state.received.lock().unwrap().push(Received {
                    session,
                    message,
                    at: tokio::time::Instant::now(),
                });
                if let (Some(body), Some(tx)) = (reply, tx.upgrade()) {
                    let _ = tx.send(Ok(ServerMessage { body: Some(body) })).await;
                }
                if is_hello && state.end_after_welcome.lock().unwrap().contains(&session) {
                    state.current.lock().unwrap().take();
                    return;
                }
            }
        });
        Ok(Response::new(Box::pin(ReceiverStream::new(rx))))
    }
}

/// 仓库根目录。
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

/// 装好 SDK 运行时和桩节点包（testdata/stub-package，sfly-stub@0.1.0）的共享 venv；
/// 每个测试进程准备一次（scripts/stub-venv.sh）。
pub fn stub_venv() -> &'static Path {
    static VENV: OnceLock<PathBuf> = OnceLock::new();
    VENV.get_or_init(|| {
        let base = Path::new(env!("CARGO_TARGET_TMPDIR"));
        remove_stale_venvs(base);
        let venv = base.join(format!("stub-venv-{}", std::process::id()));
        let status = std::process::Command::new(repo_root().join("scripts/stub-venv.sh"))
            .arg(&venv)
            .status()
            .expect("run scripts/stub-venv.sh");
        assert!(status.success(), "scripts/stub-venv.sh failed");
        venv
    })
}

/// 删除早先测试进程留下的 venv（进程已不存在）。
fn remove_stale_venvs(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix("stub-venv-") else {
            continue;
        };
        if !Path::new("/proc").join(pid).exists() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// 以子进程方式运行的真实 Agent（[`spawn_agent`]）与它的工作目录。
pub struct AgentProcess {
    pub child: AgentChild,
    pub work_dir: tempfile::TempDir,
}

/// Agent 的隐藏选项：指向 Agent 时间偏移文件（`sfly_agent::clock`）。[`spawn_agent`] 总是设置它。
pub const AGENT_TIME_OFFSET_FILE_ENV: &str = "SFLY_AGENT_TIME_OFFSET_FILE";

impl AgentProcess {
    /// 这个 Agent 的 Agent 时间偏移文件（[`spawn_agent`] 时用环境变量交给了 Agent）。
    pub fn agent_time_offset_file(&self) -> PathBuf {
        self.work_dir.path().join(AGENT_TIME_OFFSET_FILE)
    }

    /// 模拟修改这台 Agent 的系统时间：之后 Agent 读到的 Agent 时间 = 系统时间 + `offset_ms`（负数是往回拨），
    /// 立即生效，执行任务的中途也可以改。再次调用是重新设置，不是累加；0 恢复成系统时间。
    pub fn set_agent_time_offset_ms(&self, offset_ms: i64) {
        write_agent_time_offset(&self.agent_time_offset_file(), offset_ms);
    }
}

/// Agent 时间偏移文件在 [`spawn_agent`] 的工作目录里的文件名。
const AGENT_TIME_OFFSET_FILE: &str = "agent-time-offset";

/// 把偏移量（毫秒）写进 Agent 时间偏移文件：先写临时文件再改名，Agent 不会读到写了一半的内容。
/// 自己用 [`agent_command`] 启动 Agent 的测试用它，并把 [`AGENT_TIME_OFFSET_FILE_ENV`] 指向同一个文件。
pub fn write_agent_time_offset(file: &Path, offset_ms: i64) {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    std::fs::write(&tmp, offset_ms.to_string()).unwrap();
    std::fs::rename(&tmp, file).unwrap();
}

/// 测试结束时等 Agent 收到 SIGTERM 后自行退出的上限（Agent 默认的终止宽限期是 10 秒）。
const AGENT_STOP_TIMEOUT: Duration = Duration::from_secs(15);

/// 运行中的 Agent 进程（[`agent_command`] 启动，自成进程组）。被丢弃时先发 SIGTERM，让它终止手上任务的执行器
/// 后退出（执行器自成进程组，直接 SIGKILL 掉 Agent 会留下孤儿执行器，#113）；然后杀掉 Agent 的整个进程组并等它
/// 结束：Agent 准备环境时启动的 uv（下载 Python、建 venv）在这个组里，只杀 Agent 时它们成了孤儿，在测试的
/// 临时目录删掉之后还在往里写，每次运行都留下上百 MB，填满 /tmp，还占着 CPU 拖慢后面的测试。
pub struct AgentChild {
    child: tokio::process::Child,
    /// 进程组号，就是 Agent 的进程号；Agent 被 kill() 或自己退出、已经收尸后 `child.id()` 为空，组里的进程可能还在。
    group: Option<u32>,
}

impl std::ops::Deref for AgentChild {
    type Target = tokio::process::Child;
    fn deref(&self) -> &Self::Target {
        &self.child
    }
}

impl std::ops::DerefMut for AgentChild {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.child
    }
}

impl Drop for AgentChild {
    fn drop(&mut self) {
        use nix::sys::signal::{Signal, kill, killpg};
        use nix::unistd::Pid;
        let Some(group) = self.group else {
            return;
        };
        let group = Pid::from_raw(group as i32);
        let deadline = std::time::Instant::now() + AGENT_STOP_TIMEOUT;
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = kill(group, Signal::SIGTERM);
            while matches!(self.child.try_wait(), Ok(None)) && std::time::Instant::now() < deadline
            {
                #[allow(clippy::disallowed_methods)] // Drop 里不能 await：同步地等 Agent 进程退出
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let _ = killpg(group, Signal::SIGKILL);
        // 等组里的进程都结束（被杀的孤儿由 init 收尸）再让调用方删临时目录。
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while killpg(group, None).is_ok() && std::time::Instant::now() < deadline {
            #[allow(clippy::disallowed_methods)] // Drop 里不能 await：同步地等进程组都结束
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// `agent_command(...)....spawn_agent()`：启动 Agent，得到被丢弃时连同它的子进程一起结束的 [`AgentChild`]。
pub trait SpawnAgent {
    fn spawn_agent(&mut self) -> AgentChild;
}

impl SpawnAgent for tokio::process::Command {
    fn spawn_agent(&mut self) -> AgentChild {
        let child = self.spawn().expect("spawn sfly-agent");
        let group = child.id();
        AgentChild { child, group }
    }
}

pub struct AgentOptions<'a> {
    pub server: String,
    pub name: &'a str,
    pub venv: &'a Path,
    pub args: Vec<String>,
    pub env: Vec<(&'a str, &'a str)>,
    /// 把 Agent 的标准错误接成管道（[`AgentProcess::child`] 的 `stderr`）；默认继承测试进程的。
    /// 接了就要一直读，否则管道写满会卡住 Agent。
    pub pipe_stderr: bool,
}

impl<'a> AgentOptions<'a> {
    pub fn new(server: &str, name: &'a str) -> Self {
        Self {
            server: server.to_string(),
            name,
            venv: stub_venv(),
            args: Vec::new(),
            env: Vec::new(),
            pipe_stderr: false,
        }
    }
}

/// 真实 Agent 二进制的命令：`SFLY_HOME` 指向 `home`（不读开发者自己的 `~/.sfly/agent.env`），
/// 标准输出丢弃，测试结束时被杀掉。其余参数由调用方添加。
///
/// 默认 `SFLY_UV=uv`（用测试机 PATH 上的 uv，不让 Agent 去安装自己管理的 uv）；
/// 测 Agent 管理 uv 的测试用 `env_remove("SFLY_UV")` 去掉它。默认 `SFLY_LISTEN_PORT=0`（[`sfly_agent::peer`]）。
pub fn agent_command(home: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_sfly-agent"));
    command
        .env("SFLY_HOME", home)
        .env("SFLY_UV", "uv")
        // 供其它 Agent 连接的端口由系统分配：并行的测试不抢默认端口 50052。
        .env("SFLY_LISTEN_PORT", "0")
        .stdout(Stdio::null())
        // 自成进程组：测试结束时连同 Agent 启动的 uv 等子进程一起杀掉（[`AgentChild`]）。
        .process_group(0)
        .kill_on_drop(true);
    command
}

/// 仓库约定的 Python 版本（`.python-version`）。
pub fn python_version() -> String {
    std::fs::read_to_string(repo_root().join(".python-version"))
        .unwrap()
        .trim()
        .to_string()
}

/// 仓库约定版本的 Python 解释器的绝对路径（`uv python find`）：改了 HOME 的测试里 uv 找不到自己管理的 Python。
pub fn python_interpreter() -> String {
    let output = std::process::Command::new("uv")
        .args(["python", "find", "--no-project"])
        .arg(python_version())
        .output()
        .expect("run uv python find");
    assert!(output.status.success(), "uv python find failed");
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

pub fn spawn_agent(options: AgentOptions<'_>) -> AgentProcess {
    let work_dir = tempfile::tempdir().unwrap();
    let mut command = agent_command(&work_dir.path().join("sfly-home"));
    command
        .arg("--server")
        .arg(&options.server)
        .arg("--name")
        .arg(options.name)
        .arg("--venv")
        .arg(options.venv)
        .arg("--work-dir")
        .arg(work_dir.path())
        .args(&options.args)
        .env(
            AGENT_TIME_OFFSET_FILE_ENV,
            work_dir.path().join(AGENT_TIME_OFFSET_FILE),
        )
        .envs(options.env.iter().copied());
    if options.pipe_stderr {
        command.stderr(Stdio::piped());
    }
    AgentProcess {
        child: command.spawn_agent(),
        work_dir,
    }
}

/// [`capture_stderr`] 收到的 Agent 标准错误：`lock()` 是已读到的行，[`CapturedStderr::end`] 是读到哪里为止。
#[derive(Clone)]
pub struct CapturedStderr {
    lines: Arc<Mutex<Vec<String>>>,
    end: Arc<Mutex<Option<Result<(), String>>>>,
}

impl CapturedStderr {
    pub fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, Vec<String>>> {
        self.lines.lock()
    }

    /// 还在读是 `None`；读到头（Agent 关掉了标准错误，一般是退出了）是 `Ok`；读出错是 `Err`（原因）。
    /// 结束之前读到的行都已经在列表里。
    pub fn end(&self) -> Option<Result<(), String>> {
        self.end.lock().unwrap().clone()
    }
}

/// 把 Agent 的标准错误（[`AgentOptions::pipe_stderr`]）一行一行收进一个列表，一直读到 Agent 退出：
/// 不读的话管道写满会让 Agent 卡住。读出错时不吞：打印出来、记成列表里的一行，并记进 [`CapturedStderr::end`]。
pub fn capture_stderr(agent: &mut AgentProcess) -> CapturedStderr {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let captured = CapturedStderr {
        lines: Arc::default(),
        end: Arc::default(),
    };
    let sink = captured.clone();
    let mut reader = BufReader::new(agent.child.stderr.take().expect("pipe_stderr")).lines();
    tokio::spawn(async move {
        let end = loop {
            match reader.next_line().await {
                Ok(Some(line)) => sink.lines.lock().unwrap().push(line),
                Ok(None) => break Ok(()),
                Err(error) => {
                    let error = format!("读 Agent 的标准错误出错：{error}");
                    eprintln!("{error}");
                    sink.lines.lock().unwrap().push(error.clone());
                    break Err(error);
                }
            }
        };
        *sink.end.lock().unwrap() = Some(end);
    });
    captured
}

/// 派发给桩节点包的任务。
pub fn stub_task(task_id: &str, node: &str, inputs: serde_json::Value) -> AssignTask {
    AssignTask {
        task_id: task_id.to_string(),
        attempt: 1,
        package: "sfly-stub".into(),
        package_version: "0.1.0".into(),
        node: node.into(),
        inputs_json: inputs.to_string(),
        timeout_seconds: 3600,
        run_id: "run-1".into(),
        node_id: format!("node-{node}"),
        ..Default::default()
    }
}

/// 数值经过 Agent 保持不变的测试（#450）共用的一组值。前几个数用默认配置的 serde_json 解析会差一个单位
/// （例如 7.038531e-26 读成 7.038530999999999e-26），后几个没有这个问题，一并放进来看没有被误伤。
/// 期望值由 f64 直接写出（最短表示），不经过任何解析，所以解析错了就对不上。
pub const NUMBERS: [f64; 12] = [
    29491.727857142858,
    7.038531e-26,
    123456789.12345679,
    60.157000000000004,
    1.0715660391465826e-75,
    -1.81996730402717e-179,
    -1.603964615428183e143,
    0.1,
    60.157,
    1e-7,
    5e-324,
    1.7976931348623157e308,
];

/// 记录环境里 `SFLY_TOKEN` 的 uv：每次调用把「`SFLY_TOKEN` 的值（没有时写 unset） 参数」写进 `log` 一行，然后转给
/// 测试机的 uv。
pub fn credential_logging_uv(dir: &Path, log: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt as _;
    let host = std::process::Command::new("sh")
        .args(["-c", "command -v uv"])
        .output()
        .unwrap();
    let host = String::from_utf8(host.stdout).unwrap();
    let path = dir.join("credential-logging-uv");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\necho \"${{SFLY_TOKEN-unset}} $*\" >> '{}'\nexec '{}' \"$@\"\n",
            log.display(),
            host.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}
