//! 能力端口的票据（#504）：被调用的 Agent 只接受控制面签的、给它的、它所在项目的、没过期的票据。
//! 别的项目的节点代码（直接连能力端口，带着它自己项目的票据）和不带票据的普通进程，读文件、写文件、执行命令都被拒绝；
//! 同一个项目的任务经它所在的 Agent 照常调用。

mod support;

use std::path::Path;

use serde_json::json;
use sfly_agent::proto::agent_exec_client::AgentExecClient;
use sfly_agent::proto::agent_file_read_client::AgentFileReadClient;
use sfly_agent::proto::agent_file_write_client::AgentFileWriteClient;
use sfly_agent::proto::agent_files_client::AgentFilesClient;
use sfly_agent::proto::agent_peer_server::{AgentPeer, AgentPeerServer};
use sfly_agent::proto::{
    DescribeRequest, DescribeResponse, ReadFileRequest, RunCommandRequest, StatFileRequest,
    WriteFileRequest, WriteFileStart, write_file_request,
};
use support::calls::{AgentPair, call, hold_task, referenced, request};
use support::tickets::{self, PROJECT, SEED, header, payload, sign};
use support::{AgentOptions, FakeControlPlane, spawn_agent};
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Channel;
use tonic::{Code, Request, Status};

/// 只起一台 Agent（`name`，项目 [`PROJECT`]），返回它的能力端口。
async fn one_agent(name: &str) -> (FakeControlPlane, support::AgentProcess, u16) {
    let cp = FakeControlPlane::start().await;
    let agent = spawn_agent(AgentOptions::new(&cp.url, name));
    let peer = cp.hello(0).await.peer.expect("Hello.peer");
    cp.ready().await;
    (cp, agent, u16::try_from(peer.port).unwrap())
}

fn with_ticket<T>(message: T, ticket: Option<&str>) -> Request<T> {
    let mut request = Request::new(message);
    if let Some(ticket) = ticket {
        request
            .metadata_mut()
            .insert("sfly-peer-ticket", ticket.parse().unwrap());
    }
    request
}

/// 像别的项目的节点代码那样直接连能力端口：查文件属性、读文件、写文件、执行命令，各自的结果（只看是否被拒）。
async fn attempts(port: u16, ticket: Option<&str>, dir: &Path) -> Vec<(&'static str, Status)> {
    let channel = Channel::from_shared(format!("http://127.0.0.1:{port}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let file = dir.join("secret.txt").display().to_string();
    let mut out = Vec::new();
    let stat = AgentFilesClient::new(channel.clone())
        .stat(with_ticket(StatFileRequest { path: file.clone() }, ticket))
        .await;
    out.push(("stat", stat.err().unwrap_or_else(|| Status::ok(""))));
    let read = AgentFileReadClient::new(channel.clone())
        .read(with_ticket(
            ReadFileRequest {
                path: file.clone(),
                ..Default::default()
            },
            ticket,
        ))
        .await;
    out.push(("read", read.err().unwrap_or_else(|| Status::ok(""))));
    let start = WriteFileRequest {
        part: Some(write_file_request::Part::Start(WriteFileStart {
            path: dir.join("planted.txt").display().to_string(),
        })),
    };
    let write = AgentFileWriteClient::new(channel.clone())
        .write(with_ticket(tokio_stream::iter(vec![start]), ticket))
        .await;
    out.push(("write", write.err().unwrap_or_else(|| Status::ok(""))));
    let exec = AgentExecClient::new(channel)
        .run(with_ticket(
            RunCommandRequest {
                argv: vec!["touch".into(), dir.join("ran.txt").display().to_string()],
                cwd: "/".into(),
                env: Default::default(),
                timeout_ms: 5_000,
            },
            ticket,
        ))
        .await;
    match exec {
        // 命令跑完（读完回复）再看结果：不读完就断开，远端的命令会随之结束。
        Ok(response) => {
            let mut stream = response.into_inner();
            while let Ok(Some(_)) = stream.message().await {}
            out.push(("exec", Status::ok("")));
        }
        Err(status) => out.push(("exec", status)),
    }
    out
}

#[tokio::test]
async fn another_projects_ticket_and_no_ticket_cannot_read_write_or_run() {
    let (_cp, _agent, port) = one_agent("ticket-target").await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("secret.txt"), "secret").unwrap();

    // 项目 other 的票据（控制面签的、给这台的，只是项目不对）：别的项目的节点代码手上能有的就是这种。
    let other = sign(SEED, &header(), &payload("ticket-target", "other"));
    for (op, status) in attempts(port, Some(&other), dir.path()).await {
        assert_eq!(status.code(), Code::Unauthenticated, "{op}: {status:?}");
        assert!(status.message().contains("项目 other"), "{op}: {status:?}");
    }
    // 不带票据的普通进程。
    for (op, status) in attempts(port, None, dir.path()).await {
        assert_eq!(status.code(), Code::Unauthenticated, "{op}: {status:?}");
        assert!(status.message().contains("没有带票据"), "{op}: {status:?}");
    }
    assert!(!dir.path().join("planted.txt").exists());
    assert!(!dir.path().join("ran.txt").exists());

    // 同一个项目的票据：同样的请求都执行了（被拒的确实是因为票据）。
    let own = tickets::ticket("ticket-target");
    for (op, status) in attempts(port, Some(&own), dir.path()).await {
        assert_ne!(status.code(), Code::Unauthenticated, "{op}: {status:?}");
    }
    assert!(dir.path().join("ran.txt").exists());
}

#[tokio::test]
async fn expired_wrong_target_and_bad_signature_are_each_rejected() {
    let (_cp, _agent, port) = one_agent("ticket-checks").await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();
    let first = |ticket: String| {
        let path = path.clone();
        async move { stat(port, &ticket, &path).await.unwrap_err() }
    };
    let mut expired = payload("ticket-checks", PROJECT);
    expired["exp"] = json!(tickets::now_ms() / 1000 - 1);
    let cases = [
        (sign(SEED, &header(), &expired), "过期"),
        (
            sign(SEED, &header(), &payload("another-agent", PROJECT)),
            "不是这台",
        ),
        (
            sign([7; 32], &header(), &payload("ticket-checks", PROJECT)),
            "签名不对",
        ),
    ];
    for (ticket, reason) in cases {
        let status = first(ticket).await;
        assert_eq!(status.code(), Code::Unauthenticated, "{reason}: {status:?}");
        assert!(status.message().contains(reason), "{reason}: {status:?}");
    }
}

#[tokio::test]
async fn a_task_of_the_same_project_calls_through_its_agent_and_a_wrong_ticket_is_refused() {
    let pair = AgentPair::start("runner-tickets", "source-tickets").await;
    let mut wrong = pair.source_ref("source-tickets");
    wrong.ticket = sign(SEED, &header(), &payload("source-tickets", "other"));
    hold_task(
        &pair.runner_cp,
        "task-good",
        vec![pair.source_ref("source-tickets")],
    )
    .await;
    let stat = |task: &str| request(task, "source-tickets", "files.stat", json!({ "path": "/" }));
    call(&pair.socket(), stat("task-good")).await.result();

    hold_task(&pair.runner_cp, "task-wrong", vec![wrong]).await;
    let (kind, message) = call(&pair.socket(), stat("task-wrong")).await.error();
    assert_eq!(kind, "permission_denied");
    assert_eq!(
        message,
        "Agent source-tickets 拒绝了这次调用：票据是项目 other 的，这台 Agent 属于项目 default"
    );
}

/// 不校验票据的旧版本 Agent：Describe 不带 `verifies_tickets`。
struct OldAgent;

#[tonic::async_trait]
impl AgentPeer for OldAgent {
    async fn describe(
        &self,
        _request: Request<DescribeRequest>,
    ) -> Result<tonic::Response<DescribeResponse>, Status> {
        Ok(tonic::Response::new(DescribeResponse {
            name: "old-agent".into(),
            agent_version: "0.5.0".into(),
            capabilities: sfly_agent::capabilities::reported(),
            verifies_tickets: false,
        }))
    }
}

#[tokio::test]
async fn an_agent_too_old_to_check_tickets_is_not_called() {
    let cp = FakeControlPlane::start().await;
    let runner = spawn_agent(AgentOptions::new(&cp.url, "runner-old-peer"));
    cp.hello(0).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(AgentPeerServer::new(OldAgent))
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    hold_task(
        &cp,
        "task-old-peer",
        vec![referenced("old-agent", "127.0.0.1", port)],
    )
    .await;
    let socket = support::calls::socket_of(&runner);
    let (kind, message) = call(
        &socket,
        request(
            "task-old-peer",
            "old-agent",
            "files.stat",
            json!({ "path": "/" }),
        ),
    )
    .await
    .error();
    assert_eq!(kind, "unsupported");
    assert_eq!(
        message,
        "Agent old-agent（版本 0.5.0）不校验能力端口的票据：升级这台 Agent（和控制面同一个版本）"
    );
}

/// 只查一个文件的属性（不写、不执行）：被拒时的状态，或者放行之后的回复。
async fn stat(
    port: u16,
    ticket: &str,
    path: &Path,
) -> Result<sfly_agent::proto::StatFileResponse, Status> {
    let channel = Channel::from_shared(format!("http://127.0.0.1:{port}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    AgentFilesClient::new(channel)
        .stat(with_ticket(
            StatFileRequest {
                path: path.display().to_string(),
            },
            Some(ticket),
        ))
        .await
        .map(tonic::Response::into_inner)
}

/// 起一台 Agent，返回它和它的能力端口；不等它连上控制面。端口由它自己向系统要（端口 0），从它监听上之后打印的那一行
/// 得知（有的测试里控制面不读 Hello）。先找空闲端口再交给它的话，中间这个端口可能被别人拿走：Agent 监听不了，
/// 调用连到别人那里（#832）。没等到这一行就直接失败，写明原因（退出状态、读标准错误出错、超时）和已读到的标准错误。
async fn agent_on_a_free_port(cp: &FakeControlPlane, name: &str) -> (support::AgentProcess, u16) {
    const LISTENING: &str = "listening for other agents on port ";
    let mut options = AgentOptions::new(&cp.url, name);
    options.args = vec!["--listen-port".into(), "0".into()];
    options.pipe_stderr = true;
    // 被控制面拒绝之后很快重试：放行之后不用等默认的退避。
    options.env = vec![
        ("SFLY_REJECTED_RETRY_MIN_MS", "100"),
        ("SFLY_REJECTED_RETRY_MAX_MS", "200"),
    ];
    let mut agent = spawn_agent(options);
    let stderr = support::capture_stderr(&mut agent);
    let deadline = tokio::time::Instant::now() + support::WAIT;
    loop {
        // 先看读到哪里为止，再看行：结束之前读到的行都已经在列表里，不会漏掉最后那一行。
        let end = stderr.end();
        let lines = stderr.lock().unwrap().clone();
        if let Some(port) = lines
            .iter()
            .find_map(|line| line.strip_prefix(LISTENING)?.parse::<u16>().ok())
        {
            return (agent, port);
        }
        let problem = match end {
            Some(Err(error)) => Some(error),
            Some(Ok(())) => Some(
                match tokio::time::timeout(support::WAIT, agent.child.wait()).await {
                    Ok(Ok(status)) => format!("它退出了（{status}）"),
                    Ok(Err(error)) => format!("它关掉了标准错误，取退出状态出错：{error}"),
                    Err(_) => format!("它关掉了标准错误，但 {:?} 内没有退出", support::WAIT),
                },
            ),
            None if tokio::time::Instant::now() >= deadline => {
                Some(format!("{:?} 内没有打印「{LISTENING}…」", support::WAIT))
            }
            None => None,
        };
        if let Some(problem) = problem {
            panic!(
                "Agent {name} 没有报出能力端口：{problem}\n已读到的标准错误：\n{}",
                lines.join("\n")
            );
        }
        #[allow(clippy::disallowed_methods)] // 等 Agent 打印监听上的那一行，同时看它有没有退出
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// 被调用的 Agent 还没连上控制面（刚启动、重启之后）：以 UNAVAILABLE 拒绝，调用方当成连不上、照常重连，
/// 不当成票据不对（那样监听目录、续传会就此放弃）。连上之后同一张票据、同一个请求就过了。
#[tokio::test]
async fn before_it_reaches_the_control_plane_calls_are_unavailable_then_pass() {
    let cp = FakeControlPlane::start().await;
    cp.reject_every_connection(Code::Unauthenticated, "not yet");
    let (_agent, port) = agent_on_a_free_port(&cp, "ticket-early").await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("known.txt");
    std::fs::write(&file, "hello").unwrap();
    let ticket = tickets::ticket("ticket-early");
    let status = stat(port, &ticket, &file).await.unwrap_err();
    assert_eq!(status.code(), Code::Unavailable, "{status:?}");
    assert_eq!(
        status.message(),
        "Agent ticket-early 还没连上控制面，暂时验不了票据：稍后重试"
    );
    cp.stop_rejecting();
    cp.ready().await;
    let info = stat(port, &ticket, &file).await.unwrap().file.unwrap();
    assert_eq!(info.path, file.display().to_string());
    assert_eq!(info.size, 5);
}

/// 控制面的 Welcome 没有下发项目（#504 之前的控制面）：握过手了，不是「稍后再试」：以 UNAUTHENTICATED 拒绝，
/// 写明这台 Agent 不属于任何项目，调用方不重试。
#[tokio::test]
async fn an_agent_whose_welcome_has_no_project_refuses_without_asking_to_retry() {
    let cp = FakeControlPlane::start().await;
    cp.omit_project();
    let (_agent, port) = agent_on_a_free_port(&cp, "ticket-no-project").await;
    cp.hello(0).await;
    cp.ready().await;
    let dir = tempfile::tempdir().unwrap();
    let ticket = tickets::ticket("ticket-no-project");
    let status = stat(port, &ticket, dir.path()).await.unwrap_err();
    assert_eq!(status.code(), Code::Unauthenticated, "{status:?}");
    assert!(
        status
            .message()
            .starts_with("Agent ticket-no-project 不属于任何项目"),
        "{status:?}"
    );
}
