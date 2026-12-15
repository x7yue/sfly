//! 切入点 B（Agent 一侧）：控制面要求立即更新（`UpdateNow`）：按取消流程终止手上的任务、结果被 Ack 后替换并 execve；
//! 还在下载时立即终止任务，也不接新任务（ADR 0014）。

mod support;

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::json;
use sfly_agent::AGENT_VERSION;
use sfly_agent::proto::{
    AgentMessage, AgentUpdateState, Hello, TaskStarted, TaskStatus, UpdateNow, agent_message,
    server_message,
};

use support::packages::{HttpFixture, sha256_hex};
use support::update::{
    BINARY_PATH, Start, agent_as, control_plane, install_into, new_binary, offer_binary,
    panic_with_scene, scene, scene_of, scratch, update_after,
};
use support::{FakeControlPlane, Received, stub_task, wait_for_path, wait_until};

/// 以旧版本启动、版本一致时接下一个等取消的任务（wait_cancel：启动后写 ready_file，被取消时在清理代码里写 report_file），
/// 然后控制面升级：重连后的 Welcome 给出新的目标版本和二进制（第一次下载前等 `delay`）。
/// `test` 是失配时现场另存文件用的名字。
async fn holding_a_task_when_the_control_plane_upgrades(
    test: &str,
    dir: &Path,
    delay: Duration,
) -> (
    FakeControlPlane,
    HttpFixture,
    tokio::process::Child,
    PathBuf,
    Vec<u8>,
) {
    let home = dir.join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;
    let child = agent_as(&exe, &home, &cp, "0.0.0").start();
    cp.hello(0).await;
    cp.assign(stub_task(
        "task-long",
        "wait_cancel",
        json!({ "ready_file": dir.join("ready"), "report_file": dir.join("report") }),
    ))
    .await;
    wait_for_path(&dir.join("ready")).await;

    let new = new_binary();
    offer_binary(&cp, &http, new.clone(), &sha256_hex(&new), delay);
    cp.set_target_version(AGENT_VERSION);
    cp.end_session();
    let hello = cp.hello(1).await;
    let running = hello.running_tasks.len();
    // 断言语义不变（仍要求恰好 1），只是失配时把现场拼进 panic 信息。
    if running != 1 {
        let scene = scene(dir, &home, &cp, None, &[]);
        panic_with_scene(
            &format!("第二个 Hello 的 running_tasks 期望 1，实际 {running}；Hello：{hello:?}"),
            test,
            scene,
        );
    }
    (cp, http, child, exe, new)
}

async fn update_now(cp: &FakeControlPlane) {
    cp.send(server_message::Body::UpdateNow(UpdateNow {})).await;
}

#[tokio::test]
async fn update_now_terminates_tasks_through_the_cancel_flow_then_replaces_and_execs() {
    let dir = scratch();
    let (cp, _http, mut child, exe, new) = holding_a_task_when_the_control_plane_upgrades(
        "update_now_terminates_tasks_through_the_cancel_flow_then_replaces_and_execs",
        dir.path(),
        Duration::ZERO,
    )
    .await;
    let pid = child.id();
    let (waiting, _) = update_after(&cp, "waiting for tasks", 0, |u| {
        u.state() == AgentUpdateState::WaitingForTasks
    })
    .await;
    assert_eq!(waiting.remaining_tasks, 1, "{waiting:?}");

    update_now(&cp).await;

    // 按取消流程终止：节点的清理代码执行了，结果照常上报。
    let (result, session) = cp.result("task-long").await;
    assert_eq!(session, 1);
    assert_eq!(result.status(), TaskStatus::Cancelled, "{result:?}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("report")).unwrap(),
        "cancelled"
    );
    assert!(dir.path().join("home/work/task-long/cancel").exists());

    // 结果被 Ack 后替换并 execve，新进程（同一个 PID）以目标版本握手。
    let hello = cp.hello(2).await;
    assert_eq!(hello.agent_version, AGENT_VERSION);
    assert!(hello.running_tasks.is_empty(), "{hello:?}");
    assert!(child.try_wait().unwrap().is_none(), "Agent 没有退出");
    assert_eq!(child.id(), pid);
    assert_eq!(std::fs::read(&exe).unwrap(), new, "二进制已替换");
}

#[tokio::test]
async fn update_now_while_downloading_terminates_tasks_at_once_and_takes_no_new_ones() {
    let dir = scratch();
    let (cp, _http, _child, exe, new) = holding_a_task_when_the_control_plane_upgrades(
        "update_now_while_downloading_terminates_tasks_at_once_and_takes_no_new_ones",
        dir.path(),
        Duration::from_secs(2),
    )
    .await;
    update_after(&cp, "downloading", 0, |u| {
        u.state() == AgentUpdateState::Downloading
    })
    .await;

    update_now(&cp).await;
    cp.assign(stub_task("task-rejected", "echo", json!({ "text": "hi" })))
        .await;

    // 不等下载完成就终止手上的任务。
    let (result, at) = cp.result_at("task-long").await;
    assert_eq!(result.status(), TaskStatus::Cancelled, "{result:?}");
    let downloaded = cp.received().into_iter().take(at).any(|m| match m.body {
        Some(agent_message::Body::Heartbeat(h)) => h.update.is_some_and(|u| {
            matches!(
                u.state(),
                AgentUpdateState::WaitingForTasks | AgentUpdateState::Replacing
            )
        }),
        _ => false,
    });
    assert!(!downloaded, "还在下载时就终止了任务");

    // 下载好之后立即替换。
    assert_eq!(cp.hello(2).await.agent_version, AGENT_VERSION);
    assert_eq!(std::fs::read(&exe).unwrap(), new);
    let rejected = cp.received().into_iter().any(|m| match m.body {
        Some(agent_message::Body::Result(r)) => r.task_id == "task-rejected",
        Some(agent_message::Body::Started(s)) => s.task_id == "task-rejected",
        _ => false,
    });
    assert!(!rejected, "收到立即更新后派来的任务没有被接下");
}

/// 诊断本身：造一份现场（scratch 目录、任务目录、ready/report、假控制面消息、标准错误文件、
/// 一次 HTTP 请求），断言输出里这些内容都在。不用真的连 Agent，消息直接构造（[`scene_of`]）。
#[tokio::test]
async fn the_update_diagnostics_scene_shows_messages_files_and_stderr() {
    let dir = scratch();
    let home = dir.path().join("home");
    std::fs::create_dir_all(home.join("work/task-long")).unwrap();
    std::fs::write(home.join("work/task-long/cancel"), "").unwrap();
    std::fs::write(dir.path().join("ready"), "ready").unwrap();
    std::fs::write(home.join("agent-stderr.log"), "诊断用的标准错误\n").unwrap();

    let http = HttpFixture::start().await;
    http.put(BINARY_PATH, Vec::new());
    let address = http.url.trim_start_matches("http://").to_string();
    let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
    tokio::io::AsyncWriteExt::write_all(
        &mut stream,
        format!("GET {BINARY_PATH} HTTP/1.1\r\nhost: test\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    wait_until("假 HTTP 服务端记下请求", || {
        http.requests().len() == 1
    })
    .await;

    let at = tokio::time::Instant::now();
    let received = vec![
        Received {
            session: 0,
            message: AgentMessage {
                body: Some(agent_message::Body::Hello(Hello {
                    name: "agent-update".into(),
                    agent_version: "0.0.0".into(),
                    ..Default::default()
                })),
            },
            at,
        },
        Received {
            session: 1,
            message: AgentMessage {
                body: Some(agent_message::Body::Started(TaskStarted {
                    task_id: "task-long".into(),
                    ..Default::default()
                })),
            },
            at: at + Duration::from_millis(250),
        },
    ];

    let text = scene_of(&received, dir.path(), &home, Some(&http), &[]);
    assert!(text.contains("ready（"), "{text}");
    assert!(text.contains("report（"), "{text}");
    assert!(
        text.contains("+0 ms 会话 0：Hello agent-update 版本 0.0.0 任务 []"),
        "{text}"
    );
    assert!(
        text.contains("+250 ms 会话 1：TaskStarted task-long"),
        "{text}"
    );
    assert!(
        text.contains(&format!("目录 {}：", home.join("work").display())),
        "{text}"
    );
    assert!(text.contains("  cancel"), "{text}");
    assert!(text.contains("诊断用的标准错误"), "{text}");
    assert!(
        text.contains(&format!("其中 {BINARY_PATH}：1 次")),
        "{text}"
    );

    // 标准错误太大时只带最后 64 KiB，并从整行开始：大 panic 信息不会爆。
    let big: String = (0..20_000).map(|i| format!("line {i}\n")).collect();
    std::fs::write(home.join("agent-stderr.log"), &big).unwrap();
    let text = scene_of(&[], dir.path(), &home, None, &[]);
    assert!(
        text.contains("只显示最后"),
        "没有限制大文件：{} 字节",
        text.len()
    );
    assert!(
        text.contains(&format!("文件共 {} 字节", big.len())),
        "{text}"
    );
    assert!(text.len() < 80 * 1024, "现场带了 {} 字节", text.len());
    // 截断说明那一行之后才是标准错误正文；末尾空行不算。
    let shown = text.split_once("只显示最后").unwrap().1;
    let shown = shown.split_once('\n').unwrap().1;
    if let Some(bad) = shown
        .lines()
        .find(|line| !line.is_empty() && !line.starts_with("line "))
    {
        panic!("显示了半行：{bad:?}");
    }
}
