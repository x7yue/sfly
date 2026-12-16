//! 假控制面：真实 tonic gRPC 服务端，记录收到的全部 AgentMessage，对 Hello 回 Welcome、
//! 对 TaskResult 回 Ack，可以向当前会话推送消息、主动结束会话。

use std::collections::{BTreeMap, HashSet};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use prost::Message as _;
use sfly_agent::proto::agent_gateway_server::{AgentGateway, AgentGatewayServer};
use sfly_agent::proto::{
    Ack, AgentMessage, AgentUpdate, AssignTask, DevPackages, Hello, InstallState, InstallStatus,
    LogLine, ServerMessage, TaskAction, TaskDisposition, TaskResult, TelemetryAck,
    TelemetryStreams, Welcome, agent_message, server_message,
};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tokio_stream::{Stream, StreamExt};
use tonic::{Request, Response, Status, Streaming};

use super::ports::{pick_unused_port, used_ports};
use super::tickets;
use super::wait::WAIT;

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
    /// Welcome 中的主机快照间隔（毫秒，0 = Agent 默认值，#287）。
    host_snapshot_interval_ms: AtomicU32,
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
    /// Welcome 里不给 `report_dev_packages`（升级前的控制面，#1215）：收到这种 Welcome 的 Agent 一条 DevPackages 都不发。
    omit_report_dev_packages: AtomicBool,
    /// 之后收到的遥测不回 `TelemetryAck`（模拟「控制面没来得及确认」，#1166）。
    no_telemetry_ack: AtomicBool,
    /// Welcome 不带 `telemetry_acks`（旧控制面的样子，#1166）：Agent 退回「交给传输层就释放」，这里也不回确认。
    omit_telemetry_acks: AtomicBool,
    /// 当前会话的序号（`ack_telemetry_now` 要知道按哪个会话的收件算水位）。
    current_session: Mutex<Option<usize>>,
    /// 按会话（序号从 0 开始）强制 Welcome 带 / 不带 `telemetry_acks`（没列出的照常按 Hello 的能力位）。
    telemetry_acks_override: Mutex<BTreeMap<usize, bool>>,
    /// 手动确认（[`FakeControlPlane::ack_telemetry_through`]）已经报出去的水位：(任务, 尝试) → 四路水位。
    manual_acks: Mutex<BTreeMap<(String, u32), TelemetryStreams>>,
    /// 每个会话回了 Welcome 之后，那条 Welcome 里的 `telemetry_acks`。
    welcome_telemetry_acks: Mutex<BTreeMap<usize, bool>>,
}

/// [`FakeControlPlane::ack_telemetry_through`] 指名抬哪一路水位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AckStream {
    Logs,
    Metrics,
    Actions,
    Summary,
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
    /// 在一个随机端口上启动，端口不是这个测试进程里任何假控制面用过的（见 [`super::pick_unused_port`]）。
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

    /// 已收到的全部开发包清单上报（DevPackages，#1215），按到达顺序。
    pub fn dev_packages(&self) -> Vec<DevPackages> {
        self.received()
            .into_iter()
            .filter_map(|m| match m.body {
                Some(agent_message::Body::DevPackages(p)) => Some(p),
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

    /// 之后的 Welcome 要求的主机快照间隔（#287）。
    pub fn set_host_snapshot_interval(&self, interval: Duration) {
        self.state
            .host_snapshot_interval_ms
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

    /// 之后的 Welcome 不给 `report_dev_packages`（升级前的控制面的样子，#1215）：Agent 一条 DevPackages 都不发。
    pub fn omit_report_dev_packages(&self) {
        self.state
            .omit_report_dev_packages
            .store(true, Ordering::SeqCst);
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

    /// 之后收到的遥测不再回 `TelemetryAck`，直到 [`start_acking_telemetry`](Self::start_acking_telemetry)：
    /// 模拟「已经发到控制面、还没被确认」这一段（#1166）。
    pub fn stop_acking_telemetry(&self) {
        self.state.no_telemetry_ack.store(true, Ordering::SeqCst);
    }

    /// 之后收到的遥测恢复回 `TelemetryAck`。
    pub fn start_acking_telemetry(&self) {
        self.state.no_telemetry_ack.store(false, Ordering::SeqCst);
    }

    /// 之后的 Welcome 不带 `telemetry_acks`（旧控制面的样子，#1166）：Agent 退回「交给传输层就释放」，
    /// 假控制面也不回确认。这个开关一旦打开就不再关。
    pub fn omit_telemetry_acks(&self) {
        self.state.omit_telemetry_acks.store(true, Ordering::SeqCst);
    }

    /// 只对第 `session` 个会话（从 0 开始，精确匹配）强制 Welcome 带（`true`）或不带（`false`）`telemetry_acks`：
    /// 模拟 Agent 重连之后遇上的控制面换了能力位（#1372）。没设过的会话照常按 Hello 里的能力位。
    pub fn set_telemetry_acks(&self, session: usize, on: bool) {
        self.state
            .telemetry_acks_override
            .lock()
            .unwrap()
            .insert(session, on);
    }

    /// 只把 `task_id` / `attempt` 的 `stream` 这一路水位抬到 `seq` 并补发一条 `TelemetryAck`（#1372）：
    /// 其余流、别的任务保持上一次手动确认的值（没确认过的是 0）。用来模拟控制面只处置到半路——ack 只盖住
    /// Agent 未确认缓冲的队头一段，后面的还得留在缓冲里等下一次确认或重连重发。水位只升不降。
    pub async fn ack_telemetry_through(
        &self,
        task_id: &str,
        attempt: u32,
        stream: AckStream,
        seq: u64,
    ) {
        let streams = {
            let mut all = self.state.manual_acks.lock().unwrap();
            let entry = all
                .entry((task_id.to_string(), attempt))
                .or_insert_with(|| TelemetryStreams {
                    task_id: task_id.to_string(),
                    attempt,
                    ..Default::default()
                });
            let slot = match stream {
                AckStream::Logs => &mut entry.logs,
                AckStream::Metrics => &mut entry.metrics,
                AckStream::Actions => &mut entry.actions,
                AckStream::Summary => &mut entry.summary,
            };
            *slot = (*slot).max(seq);
            all.values().cloned().collect::<Vec<_>>()
        };
        let tx = self.state.current.lock().unwrap().clone();
        if let Some(tx) = tx {
            let ack = ServerMessage {
                body: Some(server_message::Body::TelemetryAck(TelemetryAck { streams })),
            };
            let _ = tx.send(Ok(ack)).await;
        }
    }

    /// 第 `session` 个会话（从 0 开始）的 Welcome 里带没带 `telemetry_acks`；还没握手完是 None。
    pub fn welcome_telemetry_acks(&self, session: usize) -> Option<bool> {
        self.state
            .welcome_telemetry_acks
            .lock()
            .unwrap()
            .get(&session)
            .copied()
    }

    /// 按当前会话已经收到的遥测回一条累计确认（ack 关着时用来手动放行）。
    pub async fn ack_telemetry_now(&self) {
        let session = *self.state.current_session.lock().unwrap();
        let Some(session) = session else { return };
        let streams = telemetry_watermarks(&self.state, session);
        let tx = self.state.current.lock().unwrap().clone();
        if let Some(tx) = tx {
            let ack = ServerMessage {
                body: Some(server_message::Body::TelemetryAck(TelemetryAck { streams })),
            };
            let _ = tx.send(Ok(ack)).await;
        }
    }
}

/// 这条消息属于哪一路遥测：(任务, 尝试, 第几路, 序号)。都不是时返回 None。
/// 任务 ID 持有一份：调用方常常要在消息被记进 `received`（移走）之后再算水位。
fn telemetry_of(message: &AgentMessage) -> Option<(String, u32, usize, u64)> {
    match &message.body {
        Some(agent_message::Body::Logs(batch)) => Some((
            batch.task_id.clone(),
            batch.attempt,
            0,
            batch.lines.iter().map(|line| line.seq).max().unwrap_or(0),
        )),
        Some(agent_message::Body::Metrics(batch)) => {
            Some((batch.task_id.clone(), batch.attempt, 1, batch.seq))
        }
        Some(agent_message::Body::Actions(batch)) => {
            Some((batch.task_id.clone(), batch.attempt, 2, batch.seq))
        }
        Some(agent_message::Body::ActionSummary(summary)) => {
            Some((summary.task_id.clone(), summary.attempt, 3, summary.seq))
        }
        _ => None,
    }
}

/// 把这个任务的这一路水位推到 `seq`（只升不降）。
fn raise(
    all: &mut BTreeMap<(String, u32), TelemetryStreams>,
    task_id: String,
    attempt: u32,
    stream: usize,
    seq: u64,
) {
    let entry = all
        .entry((task_id.clone(), attempt))
        .or_insert_with_key(|(task_id, attempt)| TelemetryStreams {
            task_id: task_id.clone(),
            attempt: *attempt,
            ..Default::default()
        });
    let slot = match stream {
        0 => &mut entry.logs,
        1 => &mut entry.metrics,
        2 => &mut entry.actions,
        _ => &mut entry.summary,
    };
    *slot = (*slot).max(seq);
}

/// 第 `session` 个会话收到的遥测，按 (任务, 尝试) 累计到第几个（和 A1 一样：收下就算最终处置）。
fn telemetry_watermarks(state: &State, session: usize) -> Vec<TelemetryStreams> {
    let mut all: BTreeMap<(String, u32), TelemetryStreams> = BTreeMap::new();
    for r in state
        .received
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.session == session)
    {
        let Some((task_id, attempt, stream, seq)) = telemetry_of(&r.message) else {
            continue;
        };
        raise(&mut all, task_id, attempt, stream, seq);
    }
    all.into_values().collect()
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
        *state.current_session.lock().unwrap() = Some(session);
        let (tx, rx) = mpsc::channel(16);
        *state.current.lock().unwrap() = Some(tx.clone());
        let tx = tx.downgrade();
        tokio::spawn(async move {
            // 这条连接上的 Hello 声明了认识 TelemetryAck（#1166）：之后才回确认。
            let mut acks_telemetry = false;
            // 这条连接上已经收下（＝已最终处置）的遥测水位，回确认时就发这一份。
            let mut acked: BTreeMap<(String, u32), TelemetryStreams> = BTreeMap::new();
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
                        // 这条连接的能力位：Hello 声明认识 + 全局开关（模拟旧控制面）+ 按会话的强制开关。
                        acks_telemetry = hello.telemetry_acks
                            && !state.omit_telemetry_acks.load(Ordering::SeqCst)
                            && state
                                .telemetry_acks_override
                                .lock()
                                .unwrap()
                                .get(&session)
                                .copied()
                                .unwrap_or(true);
                        // 新会话：上一次手动确认的水位不带走（重连后新连接从 0 起算）。
                        state.manual_acks.lock().unwrap().clear();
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
                            host_snapshot_interval_ms: state
                                .host_snapshot_interval_ms
                                .load(Ordering::SeqCst),
                            // 和真控制面一样按 Hello 里的能力位回填（#1166）；测试旧控制面时用
                            // [`FakeControlPlane::omit_telemetry_acks`]，按连接切换用
                            // [`FakeControlPlane::set_telemetry_acks`]。
                            telemetry_acks: acks_telemetry,
                            // 真控制面每条 Welcome 都带这个位（#1215）；假控制面跟着带。测试旧控制面时用
                            // [`FakeControlPlane::omit_report_dev_packages`] 去掉它。
                            report_dev_packages: !state
                                .omit_report_dev_packages
                                .load(Ordering::SeqCst),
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
                if is_hello {
                    state
                        .welcome_telemetry_acks
                        .lock()
                        .unwrap()
                        .insert(session, acks_telemetry);
                }
                // 遥测的累计确认（#1166）：收下就算最终处置，按这个会话收到的最大序号回一条。
                // 水位只升不降，所以每条新到的遥测把它往前推一格，直接把整张表发过去。
                let telemetry = acks_telemetry
                    .then(|| telemetry_of(&message))
                    .flatten()
                    .filter(|_| {
                        !state.no_telemetry_ack.load(Ordering::SeqCst)
                            && !state.omit_telemetry_acks.load(Ordering::SeqCst)
                    });
                state.received.lock().unwrap().push(Received {
                    session,
                    message,
                    at: tokio::time::Instant::now(),
                });
                if let (Some(body), Some(tx)) = (reply, tx.upgrade()) {
                    let _ = tx.send(Ok(ServerMessage { body: Some(body) })).await;
                }
                if let Some((task_id, attempt, stream, seq)) = telemetry {
                    raise(&mut acked, task_id, attempt, stream, seq);
                    if let Some(tx) = tx.upgrade() {
                        let ack = ServerMessage {
                            body: Some(server_message::Body::TelemetryAck(TelemetryAck {
                                streams: acked.values().cloned().collect(),
                            })),
                        };
                        let _ = tx.send(Ok(ack)).await;
                    }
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
