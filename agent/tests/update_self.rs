//! 切入点 B（Agent 一侧）：能自更新时的成功路径：下载、排空手上的任务直到结果被 Ack、替换二进制并 execve；
//! 控制面更旧时照样降级、共用 `SFLY_HOME` 的两个 Agent 只替换一次、自更新后执行一次 `uv self update`（ADR 0014）。

mod support;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::time::Duration;

use serde_json::json;
use sfly_agent::AGENT_VERSION;
use sfly_agent::proto::{AgentUpdateState, InstallState, TaskStatus, agent_message};

use support::packages::{HttpFixture, fresh_venv, sha256_hex, venv_of};
use support::update::{
    BINARY_PATH, Start, agent_as, bin_entries, control_plane, hello_as, install_into, new_binary,
    offer_binary, original_binary, scratch, update_after,
};
use support::{repo_root, stub_task, wait_for_path};

/// `sfly dev` 连接的本地 socket 单独放在 /tmp 下的小目录里：Unix 域套接字的路径最多 107 字节，
/// worktree 较深时 `scratch` 下的 `work/agent.sock` 会超出（#144）。目录里只有 socket，不占 tmpfs 空间。
fn short_socket_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("sfly-sock")
        .tempdir_in("/tmp")
        .unwrap()
}

#[tokio::test]
async fn self_update_downloads_first_then_drains_until_results_are_acked_then_replaces_and_execs() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    // 一开始版本一致：先让 Agent 接下一个任务。
    let cp = control_plane("").await;
    let mut child = agent_as(&exe, &home, &cp, "0.0.0").start();
    let pid = child.id();
    cp.hello(0).await;
    let (ready, release) = (dir.path().join("ready"), dir.path().join("release"));
    cp.assign(stub_task(
        "task-gate",
        "gate",
        json!({ "ready_file": ready, "release_file": release }),
    ))
    .await;
    wait_for_path(&ready).await;

    // 控制面升级：重连后 Welcome 给出新的目标版本；下载先慢一点，能看到「下载中」。
    let new = new_binary();
    offer_binary(
        &cp,
        &http,
        new.clone(),
        &sha256_hex(&new),
        Duration::from_millis(500),
    );
    cp.set_target_version(AGENT_VERSION);
    cp.stop_acking();
    cp.end_session();
    let hello = cp.hello(1).await;
    assert_eq!(hello.agent_version, "0.0.0");
    assert_eq!(hello.running_tasks.len(), 1, "{hello:?}");

    let (_, downloading) = update_after(&cp, "downloading", 0, |u| {
        u.state() == AgentUpdateState::Downloading
    })
    .await;
    let (waiting, at) = update_after(&cp, "waiting for tasks", downloading, |u| {
        u.state() == AgentUpdateState::WaitingForTasks
    })
    .await;
    assert_eq!(waiting.remaining_tasks, 1, "{waiting:?}");

    // 排空期间不接新任务：派来的任务既不执行也不在心跳里续约（控制面会按 agent_lost 处理）。
    cp.assign(stub_task("task-rejected", "echo", json!({ "text": "hi" })))
        .await;

    // 任务结束、结果还没被 Ack：继续等。
    std::fs::write(&release, "").unwrap();
    let (result, result_at) = cp.result_at("task-gate").await;
    assert_eq!(result.status(), TaskStatus::Success, "{result:?}");
    assert!(result_at > at);
    let (still, _) = update_after(&cp, "still waiting for the ack", result_at, |u| {
        u.state() == AgentUpdateState::WaitingForTasks
    })
    .await;
    assert_eq!(still.remaining_tasks, 1, "{still:?}");
    assert_eq!(std::fs::read(&exe).unwrap(), original_binary(), "还没替换");

    // 断线重连后继续排空：重新上报结果，收到 Ack 后替换并 execve。
    cp.start_acking();
    cp.end_session();
    let hello = cp.hello(2).await;
    assert_eq!(hello.agent_version, "0.0.0");
    assert_eq!(hello.running_tasks.len(), 1, "{hello:?}");
    update_after(&cp, "replacing", 0, |u| {
        u.state() == AgentUpdateState::Replacing
    })
    .await;

    // 新进程（同一个 PID）以目标版本握手，手上没有任务。
    let hello = cp.hello(3).await;
    assert_eq!(hello.agent_version, AGENT_VERSION);
    assert!(hello.running_tasks.is_empty(), "{hello:?}");
    assert!(child.try_wait().unwrap().is_none(), "Agent 没有退出");
    assert_eq!(child.id(), pid);
    assert_eq!(std::fs::read(&exe).unwrap(), new, "二进制已替换");
    assert_eq!(
        std::fs::read(home.join("bin/sfly-agent.prev")).unwrap(),
        original_binary(),
        "旧二进制保存为 .prev"
    );
    // 新进程处理完 Welcome 后心跳上报「不需要更新」。
    cp.wait_for("no update needed", |all| {
        all.iter()
            .any(|r| {
                r.session == 3
                    && matches!(&r.message.body, Some(agent_message::Body::Heartbeat(h))
                    if h.update.as_ref().is_some_and(|u| u.state() == AgentUpdateState::None))
            })
            .then_some(())
    })
    .await;
    // 没有留下下载的临时文件；新版本握手成功后删掉了状态文件；锁文件留着给下一次替换用。
    assert_eq!(
        bin_entries(&home),
        [".sfly-agent.lock", "sfly-agent", "sfly-agent.prev"]
    );
    assert_eq!(http.count(BINARY_PATH), 1, "重连后没有重新下载");

    let rejected = cp.received().into_iter().any(|m| match m.body {
        Some(agent_message::Body::Result(r)) => r.task_id == "task-rejected",
        Some(agent_message::Body::Started(s)) => s.task_id == "task-rejected",
        Some(agent_message::Body::Heartbeat(h)) => {
            h.running_tasks.iter().any(|t| t.task_id == "task-rejected")
        }
        _ => false,
    });
    assert!(!rejected, "排空期间派来的任务没有被接下");
}

#[tokio::test]
async fn self_update_also_downgrades_when_the_control_plane_is_older() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane(AGENT_VERSION).await;
    let new = new_binary();
    offer_binary(&cp, &http, new.clone(), &sha256_hex(&new), Duration::ZERO);
    let _agent = agent_as(&exe, &home, &cp, "9.9.9").start();

    assert_eq!(cp.hello(0).await.agent_version, "9.9.9");
    assert_eq!(cp.hello(1).await.agent_version, AGENT_VERSION);
    assert_eq!(std::fs::read(&exe).unwrap(), new);
}

#[tokio::test]
async fn two_agents_sharing_sfly_home_replace_the_binary_only_once() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane(AGENT_VERSION).await;
    let new = new_binary();
    offer_binary(&cp, &http, new.clone(), &sha256_hex(&new), Duration::ZERO);
    let spawn = |name: &str| {
        let mut command = agent_as(&exe, &home, &cp, "0.0.0");
        command
            .args(["--name", name, "--work-dir"])
            .arg(home.join(format!("work-{name}")));
        command.start()
    };
    let _a = spawn("agent-a");
    let _b = spawn("agent-b");

    hello_as(&cp, "agent-a", AGENT_VERSION).await;
    hello_as(&cp, "agent-b", AGENT_VERSION).await;
    assert_eq!(std::fs::read(&exe).unwrap(), new);
    // 第二个替换的话，.prev 会变成第一个装上的新版本。
    assert_eq!(
        std::fs::read(home.join("bin/sfly-agent.prev")).unwrap(),
        original_binary(),
        "只替换了一次"
    );
}

/// 记录参数的 uv：每次调用把参数写进 `log` 一行；`self update` 直接成功，其余转给测试机的 uv。
fn recording_uv(path: &Path, log: &Path) {
    let output = std::process::Command::new("sh")
        .args(["-c", "command -v uv"])
        .output()
        .unwrap();
    let uv = String::from_utf8(output.stdout).unwrap();
    std::fs::write(
        path,
        format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\n[ \"$1 $2\" = 'self update' ] && exit 0\nexec '{}' \"$@\"\n",
            log.display(),
            uv.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test]
async fn after_self_update_uv_is_updated_once_and_dev_packages_are_still_loaded() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    // Agent 管理的 uv（不指定 --uv）：SFLY_HOME/bin/uv。
    let log = dir.path().join("uv.log");
    recording_uv(&home.join("bin/uv"), &log);
    let self_updates = || {
        std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("self update"))
            .count()
    };
    let http = HttpFixture::start().await;
    let venv = fresh_venv(true);
    let cp = control_plane("").await;
    let sockets = short_socket_dir();
    let socket = sockets.path().join("agent.sock");
    let mut command = tokio::process::Command::new(&exe);
    command
        .env("SFLY_HOME", &home)
        .env("UV_CACHE_DIR", venv.path().join("uv-cache"))
        .args(["--server", &cp.url, "--name", "agent-dev-update"])
        .arg("--dev-socket")
        .arg(&socket)
        .arg("--venv")
        .arg(venv_of(&venv))
        .args(["--index-url", &http.index_url()])
        .args(["--version-override", "0.0.0"])
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true);
    let _agent = command.start();
    cp.hello(0).await;

    // 用 sfly dev 加载开发版本。
    let project = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(project.path().join("src/sfly_devup")).unwrap();
    std::fs::write(
        project.path().join("pyproject.toml"),
        "[project]\nname = \"sfly-devup\"\nversion = \"0.9.0\"\ndependencies = []\n",
    )
    .unwrap();
    std::fs::write(
        project.path().join("src/sfly_devup/__init__.py"),
        "from sfly import node\n\n\n@node\ndef about() -> dict:\n    return {\"source\": \"dev\"}\n",
    )
    .unwrap();
    let output = std::process::Command::new("uv")
        .args(["run", "--locked", "--quiet", "sfly", "dev"])
        .arg(project.path())
        .arg("--socket")
        .arg(&socket)
        .current_dir(repo_root())
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    cp.install_status("sfly-devup", "dev", InstallState::Installed)
        .await;
    assert_eq!(self_updates(), 0);

    let new = new_binary();
    offer_binary(&cp, &http, new.clone(), &sha256_hex(&new), Duration::ZERO);
    cp.set_target_version(AGENT_VERSION);
    cp.end_session();

    let hello = hello_as(&cp, "agent-dev-update", AGENT_VERSION).await;
    // Hello 不再带开发包清单（#1215）：这次连接的 DevPackages 上报它。
    assert!(hello.dev_packages.is_empty(), "{hello:?}");
    let reported = cp
        .wait_for("the dev package list after reconnect", |all| {
            all.iter().find_map(|r| match &r.message.body {
                Some(agent_message::Body::DevPackages(p))
                    if r.session == 1 && p.packages.iter().any(|p| p.name == "sfly-devup") =>
                {
                    Some(p.clone())
                }
                _ => None,
            })
        })
        .await;
    assert_eq!(reported.packages.len(), 1, "{reported:?}");
    let mut task = stub_task("task-dev", "about", json!({}));
    task.package = "sfly-devup".into();
    task.package_version = "dev".into();
    cp.assign(task).await;
    let (result, _) = cp.result("task-dev").await;
    assert_eq!(result.status(), TaskStatus::Success, "{result:?}");
    let outputs: serde_json::Value = serde_json::from_str(&result.outputs_json).unwrap();
    assert_eq!(outputs, json!({ "source": "dev" }));

    assert_eq!(self_updates(), 1, "自更新后首次启动执行了 uv self update");
    assert!(!home.join("bin/.uv-update").exists(), "标记已清除");
    assert!(home.join("bin/sfly-agent.prev").exists());
}
