//! 切入点 B（Agent 一侧）：Agent 的统一目录 `SFLY_HOME`（默认 `~/.sfly`）。
//!
//! - 不指定 `--venv`、`--work-dir` 时，共享 venv、工作目录和 dev socket 都在 `SFLY_HOME` 下，与启动目录无关；
//! - Agent 启动时读取 `SFLY_HOME/agent.env`，命令行参数和环境变量优先；
//! - 共享 venv 在收到 Welcome 之后才创建：控制面不可达时不创建。

mod support;

use std::path::Path;
use std::process::Stdio;

use support::{FakeControlPlane, SpawnAgent, WAIT, agent_command, python_interpreter, stub_venv};
use tokio::io::{AsyncBufReadExt, BufReader};

/// 在 `cwd` 下启动 Agent，只给控制面地址、名称和 Python，venv 与工作目录用默认值。
fn agent_in(
    home: &Path,
    cwd: &Path,
    cp: &FakeControlPlane,
    cache: &Path,
) -> tokio::process::Command {
    let mut command = agent_command(home);
    command
        .args(["--server", &cp.url, "--name", "agent-home"])
        .args(["--python", &python_interpreter()])
        .env("UV_CACHE_DIR", cache)
        .current_dir(cwd);
    command
}

#[tokio::test]
async fn venv_work_dir_and_dev_socket_default_to_sfly_home_wherever_the_agent_starts() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("custom-home");
    let cwd = dir.path().join("elsewhere");
    std::fs::create_dir_all(&cwd).unwrap();
    let cp = FakeControlPlane::start().await;

    let _agent = agent_in(&home, &cwd, &cp, &dir.path().join("uv-cache")).spawn_agent();
    cp.hello(0).await;
    support::wait_for_path(&home.join("venv/bin/python")).await;
    support::wait_for_path(&home.join("work/agent.sock")).await;
    assert!(!cwd.join("venv").exists() && !cwd.join("work").exists());
}

#[tokio::test]
async fn sfly_home_defaults_to_dot_sfly_in_the_home_directory() {
    let dir = tempfile::tempdir().unwrap();
    let user = dir.path().join("user");
    let cwd = dir.path().join("elsewhere");
    std::fs::create_dir_all(&cwd).unwrap();
    let cp = FakeControlPlane::start().await;

    let mut command = agent_in(Path::new(""), &cwd, &cp, &dir.path().join("uv-cache"));
    let _agent = command
        .env_remove("SFLY_HOME")
        .env("HOME", &user)
        .spawn_agent();
    cp.hello(0).await;
    support::wait_for_path(&user.join(".sfly/venv/bin/python")).await;
    support::wait_for_path(&user.join(".sfly/work/agent.sock")).await;
}

#[tokio::test]
async fn agent_env_provides_settings_and_command_line_and_environment_override_it() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let cp = FakeControlPlane::start().await;
    std::fs::write(
        home.join("agent.env"),
        format!(
            "# install.sh 写入的配置\n\nSFLY_SERVER={}\nSFLY_AGENT_NAME=\"from-file\"\nSFLY_SLOTS=3\nSFLY_VENV='{}'\n\
             SFLY_CONTROL_PLANE_URL=http://127.0.0.1:1\n",
            cp.url,
            stub_venv().display()
        ),
    )
    .unwrap();

    // 只有 agent.env：控制面地址、名称、槽位和 venv 都来自它。
    let mut first = agent_command(&home).spawn_agent();
    let hello = cp.hello(0).await;
    assert_eq!((hello.name.as_str(), hello.slots), ("from-file", 3));
    assert!(
        hello
            .installed_packages
            .iter()
            .any(|p| p.name == "sfly-stub"),
        "SFLY_VENV 指向装好桩节点包的 venv：{hello:?}"
    );
    first.kill().await.unwrap();

    // 命令行参数和环境变量覆盖 agent.env。
    let _second = agent_command(&home)
        .args(["--name", "from-cli"])
        .env("SFLY_SLOTS", "5")
        .spawn_agent();
    let hello = cp.hello(1).await;
    assert_eq!((hello.name.as_str(), hello.slots), ("from-cli", 5));
}

#[tokio::test]
async fn shared_venv_is_created_only_after_welcome() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    // Agent 启动时控制面还不在这个端口上。端口由假控制面挑（记进这个进程里假控制面用过的端口，并行的测试起假控制面时
    // 不会再拿到它），挑完马上关掉；关掉之后用一个只绑定、不监听的 socket 占着，直到控制面上线：连接被拒绝，别的进程也绑不了它。
    // 只绑一下再放掉的话，并行的测试起假控制面时系统可能把这个端口给了它：这里的 Agent 连上了别人的假控制面，收到 Welcome
    // 就创建了 venv，别人的假控制面也收到了这个 Agent 的 Hello（CI 里两边同时失败，#832）。
    let port = FakeControlPlane::start().await.port;
    let reserved = std::sync::Mutex::new(None);
    support::wait_until("the closed fake control plane to release its port", || {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        let bound = socket.bind(([127, 0, 0, 1], port).into()).is_ok();
        if bound {
            *reserved.lock().unwrap() = Some(socket);
        }
        bound
    })
    .await;
    let mut agent = agent_command(&home)
        .args(["--server", &format!("http://127.0.0.1:{port}")])
        .args(["--name", "agent-late", "--python", &python_interpreter()])
        .env("UV_CACHE_DIR", dir.path().join("uv-cache"))
        .stderr(Stdio::piped())
        .spawn_agent();

    // 控制面不可达：Agent 重试了两次连接，venv 仍未创建。
    let mut stderr = BufReader::new(agent.stderr.take().unwrap()).lines();
    let mut failures = 0;
    while failures < 2 {
        let line = tokio::time::timeout(WAIT, stderr.next_line())
            .await
            .expect("agent keeps retrying")
            .unwrap()
            .expect("agent is running");
        if line.contains("cannot connect") {
            failures += 1;
        }
    }
    assert!(!home.join("venv").exists(), "控制面不可达时不创建 venv");
    tokio::spawn(async move { while let Ok(Some(_)) = stderr.next_line().await {} });

    // 控制面上线：收到 Welcome 后创建 venv。
    drop(reserved);
    let cp = FakeControlPlane::start_on(port).await;
    cp.hello(0).await;
    support::wait_for_path(&home.join("venv/bin/python")).await;
}
