//! Agent 与控制面之间的连接保活（#730）：连接静默中断（对端不再应答、也没有任何错误）之后 Agent 自己发现并重连；
//! 健康的沉默连接不重连；握手中途静默中断也会重连；连接方式（消息大小上限、构造语义）没有被改变。
//!
//! 静默中断用一个进程内的 TCP 代理造出来：开关翻开后，第一条连接两个方向的字节都只收不转，不回 RST、不关；
//! 之后的连接照常转发。
#![cfg(unix)]

mod support;

use std::net::SocketAddr;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::json;
use sfly_agent::proto::agent_gateway_server::{AgentGateway, AgentGatewayServer};
use sfly_agent::proto::{AgentMessage, ServerMessage, agent_message, server_message};
use sfly_agent::{Config, HelloContent, Link, connect};
use support::{
    AgentOptions, FakeControlPlane, alive, spawn_agent, stub_task, wait_for_file, wait_until,
    wait_until_within,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_stream::StreamExt;
use tonic::{Request, Response, Status, Streaming};

/// 缩短后的探测间隔和超时（毫秒），经隐藏参数交给 Agent 二进制。
const INTERVAL_MS: &str = "300";
const TIMEOUT_MS: &str = "600";
/// 一次发现加一次重连在这个时间内必须完成（实际不到两秒；上界只防测试挂死，不是断言的依据）。
const RECONNECT_WITHIN: Duration = Duration::from_secs(10);

fn short_link() -> Link {
    Link {
        keepalive_interval: Duration::from_millis(300),
        keepalive_timeout: Duration::from_millis(600),
        ..Link::default()
    }
}

// ───────────────────────── 静默中断的代理 ─────────────────────────

/// 数服务端方向的 HTTP/2 响应头：模式 A 要等响应头已经转发给客户端（流已经打开）才让连接静默，
/// 否则这次失败会落成「流没打开」的另一种形状。只看帧头（9 字节），不解析内容。
#[derive(Default)]
struct HeadWatcher {
    buffer: Vec<u8>,
}

impl HeadWatcher {
    /// 喂进一段服务端发来的字节；返回其中完整出现的、属于某条流的 HEADERS 帧个数。
    fn push(&mut self, data: &[u8]) -> usize {
        self.buffer.extend_from_slice(data);
        let mut heads = 0;
        while self.buffer.len() >= 9 {
            let length = u32::from_be_bytes([0, self.buffer[0], self.buffer[1], self.buffer[2]]);
            let total = 9 + length as usize;
            if self.buffer.len() < total {
                break;
            }
            let kind = self.buffer[3];
            let stream = u32::from_be_bytes(self.buffer[5..9].try_into().unwrap()) & 0x7fff_ffff;
            if kind == 1 && stream != 0 {
                heads += 1;
            }
            self.buffer.drain(..total);
        }
        heads
    }
}

struct Proxy {
    addr: SocketAddr,
    /// 翻开后第一条连接静默。
    silent: Arc<AtomicBool>,
    /// 第一条连接上，已经转发给客户端的响应头个数。
    heads_forwarded: Arc<AtomicUsize>,
}

impl Proxy {
    async fn start(target: SocketAddr) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let silent = Arc::new(AtomicBool::new(false));
        let heads_forwarded = Arc::new(AtomicUsize::new(0));
        let (switch, heads) = (silent.clone(), heads_forwarded.clone());
        tokio::spawn(async move {
            let mut accepted = 0usize;
            while let Ok((client, _)) = listener.accept().await {
                let first = accepted == 0;
                accepted += 1;
                let (switch, heads) = (switch.clone(), heads.clone());
                tokio::spawn(async move {
                    let Ok(server) = TcpStream::connect(target).await else {
                        return;
                    };
                    let (client_read, client_write) = client.into_split();
                    let (server_read, server_write) = server.into_split();
                    let up = pipe(
                        client_read,
                        server_write,
                        first.then(|| switch.clone()),
                        None,
                    );
                    let down = pipe(server_read, client_write, first.then_some(switch), {
                        first.then_some(heads)
                    });
                    let _ = tokio::join!(up, down);
                });
            }
        });
        Self {
            addr,
            silent,
            heads_forwarded,
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// 让第一条连接静默：此后两个方向的字节都被收下、丢掉。
    fn go_silent(&self) {
        self.silent.store(true, Ordering::SeqCst);
    }
}

/// 把 `from` 读到的字节写给 `to`；`silent` 翻开后只读不写。`heads` 非空时数转发出去的响应头。
async fn pipe(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    silent: Option<Arc<AtomicBool>>,
    heads: Option<Arc<AtomicUsize>>,
) {
    let mut buffer = vec![0u8; 16 * 1024];
    let mut watcher = HeadWatcher::default();
    while let Ok(read) = from.read(&mut buffer).await {
        if read == 0 {
            break;
        }
        if silent.as_ref().is_some_and(|s| s.load(Ordering::SeqCst)) {
            continue;
        }
        if to.write_all(&buffer[..read]).await.is_err() {
            break;
        }
        if let Some(heads) = &heads {
            heads.fetch_add(watcher.push(&buffer[..read]), Ordering::SeqCst);
        }
    }
}

fn hello_count(cp: &FakeControlPlane) -> usize {
    cp.received()
        .iter()
        .filter(|m| matches!(m.body, Some(agent_message::Body::Hello(_))))
        .count()
}

// ───────────────────────── 已握手的连接静默中断 / 健康的沉默 ─────────────────────────

#[tokio::test]
async fn a_connection_that_goes_silent_is_noticed_and_the_agent_reconnects_with_its_tasks() {
    let cp = FakeControlPlane::start().await;
    let proxy = Proxy::start(cp.url.trim_start_matches("http://").parse().unwrap()).await;
    let mut options = AgentOptions::new(&proxy.url(), "agent-silent");
    options.env = vec![
        ("SFLY_KEEPALIVE_INTERVAL_MS", INTERVAL_MS),
        ("SFLY_KEEPALIVE_TIMEOUT_MS", TIMEOUT_MS),
    ];
    let agent = spawn_agent(options);
    cp.hello(0).await;
    cp.ready().await;
    let dir = tempfile::tempdir().unwrap();
    let ready = dir.path().join("ready");
    cp.assign(stub_task(
        "task-held",
        "wait_cancel",
        json!({ "ready_file": ready, "report_file": dir.path().join("report") }),
    ))
    .await;
    let pid: u32 = wait_for_file(&ready).await.trim().parse().unwrap();

    // 流已经正常建立、任务在跑：这条连接此后收下字节但不应答，也没有任何错误。
    proxy.go_silent();

    let hello = tokio::time::timeout(RECONNECT_WITHIN, cp.hello(1))
        .await
        .expect("Agent 没有发现静默中断的连接并重连");
    assert_eq!(
        hello
            .running_tasks
            .iter()
            .map(|t| (t.task_id.as_str(), t.attempt))
            .collect::<Vec<_>>(),
        vec![("task-held", 1)],
        "重连的 Hello 带着手上的任务"
    );
    drop(agent);
    wait_until("执行器退出", || !alive(pid)).await;
}

#[tokio::test]
#[allow(clippy::disallowed_methods)] // 确认「没有重连」：只能等过了探测间隔加超时、什么也没发生
async fn a_healthy_silent_stream_is_not_reconnected_and_stays_usable() {
    let cp = FakeControlPlane::start().await;
    let proxy = Proxy::start(cp.url.trim_start_matches("http://").parse().unwrap()).await;
    let mut options = AgentOptions::new(&proxy.url(), "agent-quiet");
    options.env = vec![
        ("SFLY_KEEPALIVE_INTERVAL_MS", INTERVAL_MS),
        ("SFLY_KEEPALIVE_TIMEOUT_MS", TIMEOUT_MS),
    ];
    let _agent = spawn_agent(options);
    cp.hello(0).await;
    cp.ready().await;

    // 假控制面沉默的时间远超过 探测间隔 + 超时（它的 HTTP/2 会自己应答探测）。
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(hello_count(&cp), 1, "没有重连");

    // 同一条流还能用：推一个任务，结果经同一个会话回来。
    cp.assign(stub_task(
        "task-after-quiet",
        "echo",
        json!({ "text": "x" }),
    ))
    .await;
    let (result, session) = cp.result("task-after-quiet").await;
    assert_eq!(result.task_id, "task-after-quiet");
    assert_eq!(session, 0);
}

// ───────────────────────── 握手中途静默中断 ─────────────────────────

#[derive(Clone, Copy, Debug)]
enum Mode {
    /// 收到 Hello 之后回响应头（流打开了），但不发 Welcome。
    HeadersNoWelcome,
    /// 收到 Hello 之后连响应头都不回。
    NoHeaders,
    /// 对照：控制面自己回一个 `Unknown` 状态（它的回答，不是连不上）。
    ServerUnknown,
}

struct Gateway {
    mode: Mode,
    hellos: Arc<AtomicUsize>,
}

type ServerStream =
    std::pin::Pin<Box<dyn tokio_stream::Stream<Item = Result<ServerMessage, Status>> + Send>>;

#[tonic::async_trait]
impl AgentGateway for Gateway {
    type SessionStream = ServerStream;

    async fn session(
        &self,
        request: Request<Streaming<AgentMessage>>,
    ) -> Result<Response<Self::SessionStream>, Status> {
        let mut inbound = request.into_inner();
        let hellos = self.hellos.clone();
        match self.mode {
            Mode::HeadersNoWelcome => {
                tokio::spawn(async move {
                    if inbound.next().await.is_some() {
                        hellos.fetch_add(1, Ordering::SeqCst);
                    }
                    while inbound.next().await.is_some() {}
                });
                Ok(Response::new(Box::pin(tokio_stream::pending())))
            }
            Mode::ServerUnknown => {
                drop(inbound);
                hellos.fetch_add(1, Ordering::SeqCst);
                Err(Status::unknown("answered by the control plane"))
            }
            Mode::NoHeaders => {
                if inbound.next().await.is_some() {
                    hellos.fetch_add(1, Ordering::SeqCst);
                }
                std::future::pending::<()>().await;
                unreachable!()
            }
        }
    }
}

async fn start_gateway(mode: Mode) -> (SocketAddr, Arc<AtomicUsize>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hellos = Arc::new(AtomicUsize::new(0));
    let service = Gateway {
        mode,
        hellos: hellos.clone(),
    };
    tokio::spawn(async move {
        tonic::transport::Server::builder()
            .add_service(AgentGatewayServer::new(service))
            .serve_with_incoming(tokio_stream::wrappers::TcpListenerStream::new(listener))
            .await
            .unwrap();
    });
    (addr, hellos)
}

/// 等到「服务端记下了 Hello」，模式 A 还要等响应头已经转发给客户端，然后让第一条连接静默。
async fn go_silent_after_hello(mode: Mode, proxy: &Proxy, hellos: &AtomicUsize) {
    wait_until("服务端记下 Hello", || {
        hellos.load(Ordering::SeqCst) >= 1
    })
    .await;
    if matches!(mode, Mode::HeadersNoWelcome) {
        wait_until("响应头转发给客户端", || {
            proxy.heads_forwarded.load(Ordering::SeqCst) >= 1
        })
        .await;
    } else {
        assert_eq!(
            proxy.heads_forwarded.load(Ordering::SeqCst),
            0,
            "这个模式下服务端没有回过响应头"
        );
    }
    proxy.go_silent();
}

/// `connect` 返回的错误的形状：最外层说明、链上有没有传输层错误、有没有 `Status`（及代码、是否带原因）。
#[derive(Debug, PartialEq, Eq)]
struct Shape {
    outer: String,
    transport_error: bool,
    status: Option<(tonic::Code, bool)>,
}

fn shape(error: &anyhow::Error) -> Shape {
    Shape {
        outer: error.to_string(),
        transport_error: error
            .chain()
            .any(|e| e.downcast_ref::<tonic::transport::Error>().is_some()),
        status: error
            .chain()
            .find_map(|e| e.downcast_ref::<tonic::Status>())
            .map(|s| (s.code(), std::error::Error::source(s).is_some())),
    }
}

async fn connect_through_silent_proxy(mode: Mode) -> anyhow::Error {
    let (gateway, hellos) = start_gateway(mode).await;
    let proxy = Proxy::start(gateway).await;
    let config = Config {
        link: short_link(),
        ..Config::new(proxy.url(), "agent-handshake-silent")
    };
    let attempt = tokio::spawn(async move { connect(&config, HelloContent::default()).await });
    go_silent_after_hello(mode, &proxy, &hellos).await;
    // 有界：探测间隔 + 超时之内（实际不到一秒）；上界只防挂死。
    let joined = tokio::time::timeout(Duration::from_secs(5), attempt)
        .await
        .expect("connect 没有在有界时间内返回");
    joined
        .unwrap()
        .err()
        .expect("连接静默中断后 connect 应当失败")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handshake_that_goes_silent_after_the_stream_opened_fails_in_bounded_time() {
    let error = connect_through_silent_proxy(Mode::HeadersNoWelcome).await;
    // 流打开之后连接中途断了：tonic 在本地生成带原因的 `Unknown`，链上没有传输层错误。
    // 这个形状变了，`main_loop.rs` 里判定「连不上」的单元测试要跟着看。
    assert_eq!(
        shape(&error),
        Shape {
            outer: "wait for welcome".into(),
            transport_error: false,
            status: Some((tonic::Code::Unknown, true)),
        },
        "{error:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handshake_that_goes_silent_before_the_stream_opened_fails_in_bounded_time() {
    let error = connect_through_silent_proxy(Mode::NoHeaders).await;
    let shape = shape(&error);
    assert_eq!(shape.outer, "open agent stream", "{error:?}");
    assert!(shape.transport_error, "{error:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_status_sent_by_the_control_plane_has_no_cause() {
    let (gateway, hellos) = start_gateway(Mode::ServerUnknown).await;
    let config = Config::new(format!("http://{gateway}"), "agent-handshake-answered");
    let error = connect(&config, HelloContent::default())
        .await
        .err()
        .expect("控制面回了错误状态");
    assert_eq!(hellos.load(Ordering::SeqCst), 1);
    assert_eq!(
        shape(&error),
        Shape {
            outer: "open agent stream".into(),
            transport_error: false,
            status: Some((tonic::Code::Unknown, false)),
        },
        "{error:?}"
    );
}

async fn reconnects_after_a_silent_handshake(mode: Mode) {
    let (gateway, hellos) = start_gateway(mode).await;
    let proxy = Proxy::start(gateway).await;
    let mut options = AgentOptions::new(&proxy.url(), "agent-handshake-reconnect");
    options.env = vec![
        ("SFLY_KEEPALIVE_INTERVAL_MS", INTERVAL_MS),
        ("SFLY_KEEPALIVE_TIMEOUT_MS", TIMEOUT_MS),
    ];
    let _agent = spawn_agent(options);
    go_silent_after_hello(mode, &proxy, &hellos).await;
    // 第一条连接静默后，Agent 按原有的退避走第二条连接，再发一次 Hello。
    wait_until_within("第二次 Hello", RECONNECT_WITHIN, || {
        hellos.load(Ordering::SeqCst) >= 2
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handshake_that_goes_silent_after_the_stream_opened_is_retried() {
    reconnects_after_a_silent_handshake(Mode::HeadersNoWelcome).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handshake_that_goes_silent_before_the_stream_opened_is_retried() {
    reconnects_after_a_silent_handshake(Mode::NoHeaders).await;
}

// ───────────────────────── 连接方式没有被改变 ─────────────────────────

/// 一条比默认上限小、比测试消息小的上限，和一条大于它的消息。
fn assign_of_bytes(total: usize) -> server_message::Body {
    let mut task = stub_task("task-big", "echo", json!({}));
    task.inputs_json = format!("{{\"pad\":\"{}\"}}", "a".repeat(total));
    server_message::Body::Assign(task)
}

#[tokio::test]
async fn the_configured_message_limit_is_what_connect_uses() {
    const TWO_MIB: usize = 2 * 1024 * 1024;
    let cp = FakeControlPlane::start().await;

    // 上限覆盖成 1 MiB：2 MiB 的消息被拒。
    let config = Config {
        link: Link {
            max_message_bytes: 1024 * 1024,
            ..Link::default()
        },
        ..Config::new(cp.url.clone(), "agent-small-limit")
    };
    let mut connection = connect(&config, HelloContent::default())
        .await
        .expect("handshake");
    cp.send(assign_of_bytes(TWO_MIB)).await;
    let refused = connection.inbound.message().await.unwrap_err();
    assert_eq!(refused.code(), tonic::Code::OutOfRange, "{refused:?}");

    // 默认上限（4 MiB）：同一条消息被收下。
    let config = Config::new(cp.url.clone(), "agent-default-limit");
    let mut connection = connect(&config, HelloContent::default())
        .await
        .expect("handshake");
    cp.send(assign_of_bytes(TWO_MIB)).await;
    let received = connection.inbound.message().await.unwrap();
    assert!(matches!(
        received.and_then(|m| m.body),
        Some(server_message::Body::Assign(_))
    ));
}

#[test]
fn the_default_message_limit_is_four_mebibytes() {
    assert_eq!(Link::default().max_message_bytes, 4_194_304);
}

const USER: &str = "r4user";
const PASSWORD: &str = "r4pass-7c2e91";

/// 基线（改动前的代码）上量出来的行为，这里钉住，改写 `connect` 不能改变它：
/// 这个构建没有启用 tonic 的 TLS，`https://` 地址和 `http://` 一样按明文拨号（对明文的假控制面能连上）；
/// 对端不是 gRPC 服务时，错误是「打开流失败」，链上带传输层错误（所以 `unreachable()` 判真）。
#[tokio::test]
async fn http_and_https_addresses_behave_as_before() {
    let cp = FakeControlPlane::start().await;
    connect(
        &Config::new(cp.url.clone(), "agent-http"),
        HelloContent::default(),
    )
    .await
    .expect("http:// 地址连接成功");
    connect(
        &Config::new(cp.url.replacen("http://", "https://", 1), "agent-https"),
        HelloContent::default(),
    )
    .await
    .expect("https:// 地址（这个构建没有 TLS）按明文拨号，连接成功");

    let not_grpc = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = not_grpc.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = not_grpc.accept().await {
            // 一条 TLS 告警记录：对端说的不是 HTTP/2。
            let _ = stream.write_all(b"\x15\x03\x03\x00\x02\x02\x28").await;
        }
    });
    let error = connect(
        &Config::new(format!("https://{address}"), "agent-https-not-grpc"),
        HelloContent::default(),
    )
    .await
    .err()
    .expect("对端不是 gRPC 服务时连接失败");
    let shape = shape(&error);
    assert_eq!(shape.outer, "open agent stream", "{error:?}");
    assert!(shape.transport_error, "{error:?}");
    assert_eq!(
        shape.status.map(|(code, _)| code),
        Some(tonic::Code::Cancelled),
        "{error:?}"
    );
}

#[tokio::test]
async fn connect_errors_do_not_contain_the_credentials_in_the_address() {
    let server = format!("http://{USER}:{PASSWORD}@127.0.0.1:1");
    let error = connect(
        &Config::new(server, "agent-refused"),
        HelloContent::default(),
    )
    .await
    .err()
    .expect("连接被拒绝");
    for text in [
        format!("{error}"),
        format!("{error:#}"),
        format!("{error:?}"),
    ] {
        assert!(!text.contains(USER), "{text}");
        assert!(!text.contains(PASSWORD), "{text}");
    }
    assert!(format!("{error}").contains("127.0.0.1:1"), "{error}");
}

// ───────────────────────── 帮助里没有只给测试用的参数 ─────────────────────────

#[test]
fn the_help_text_does_not_mention_the_test_only_link_settings() {
    let home = tempfile::tempdir().unwrap();
    for flag in ["--help", "-h"] {
        let output = Command::new(env!("CARGO_BIN_EXE_sfly-agent"))
            .arg(flag)
            .env("SFLY_HOME", home.path())
            .env("SFLY_AGENT_NAME", "agent-help")
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            text.contains("--server"),
            "{flag}: 没有读到帮助正文：{text}"
        );
        for hidden in [
            "SFLY_KEEPALIVE_INTERVAL_MS",
            "SFLY_KEEPALIVE_TIMEOUT_MS",
            "SFLY_CONNECT_TIMEOUT_MS",
            "keepalive-interval-ms",
            "keepalive-timeout-ms",
            "connect-timeout-ms",
        ] {
            assert!(!text.contains(hidden), "{flag}: 帮助里出现了 {hidden}");
        }
    }
}
