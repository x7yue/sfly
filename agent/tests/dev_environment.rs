//! 切入点 B（Agent 一侧）：`sfly dev` 赶在环境准备完成之前到达（#1133）。本地 socket 在连上控制面之前就开了，
//! 共享 venv 要收到 Welcome 之后才创建：这段时间里 `sfly dev` 等环境准备完成再加载，不去跑还不存在的环境。

mod support;

use std::path::Path;
use support::{
    AgentProcess, FakeControlPlane, SpawnAgent, WAIT, agent_command, capture_stderr,
    python_interpreter,
};

fn dev_project(dir: &Path) -> std::path::PathBuf {
    let root = dir.join("project");
    std::fs::create_dir_all(root.join("src/sfly_late")).unwrap();
    std::fs::write(
        root.join("pyproject.toml"),
        "[project]\nname = \"sfly-late\"\nversion = \"0.9.0\"\ndependencies = []\n",
    )
    .unwrap();
    std::fs::write(
        root.join("src/sfly_late/__init__.py"),
        "from sfly import node\n\n\n@node\ndef about() -> dict:\n    return {}\n",
    )
    .unwrap();
    root
}

#[tokio::test]
async fn sfly_dev_before_the_environment_is_prepared_waits_for_it_instead_of_failing() {
    let work_dir = tempfile::tempdir().unwrap();
    let home = work_dir.path().join("home");
    let reserved = support::reserve_port();
    let port = reserved.local_addr().unwrap().port();
    let cache = work_dir.path().join("uv-cache");
    let child = agent_command(&home)
        .args(["--server", &format!("http://127.0.0.1:{port}")])
        .args(["--name", "agent-late", "--python", &python_interpreter()])
        .env("UV_CACHE_DIR", &cache)
        .stderr(std::process::Stdio::piped())
        .spawn_agent();
    let mut agent = AgentProcess { child, work_dir };
    let stderr = capture_stderr(&mut agent);
    let dir = agent.work_dir.path().to_path_buf();
    let socket = home.join("work/agent.sock");
    support::wait_for_path(&socket).await;

    let project = dev_project(&dir);
    let dev = tokio::task::spawn_blocking({
        let (project, socket) = (project.clone(), socket.clone());
        move || {
            std::process::Command::new("uv")
                .args(["run", "--locked", "--quiet", "sfly", "dev"])
                .arg(&project)
                .arg("--socket")
                .arg(&socket)
                .current_dir(support::repo_root())
                .output()
                .expect("run sfly dev")
        }
    });
    // 控制面还没上线：环境没有准备，`sfly dev` 在等，没有失败。
    support::wait_until_within("sfly dev 进入等待", WAIT * 3, || {
        stderr
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains("sfly dev 在等 Agent 准备环境"))
    })
    .await;
    assert!(!dev.is_finished(), "sfly dev 应该在等环境准备");
    assert!(!home.join("venv").exists());

    let cp = FakeControlPlane::start_reserved(reserved);
    cp.hello(0).await;
    let output = tokio::time::timeout(WAIT * 3, dev)
        .await
        .expect("sfly dev finishes once the environment is ready")
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success(), "{text}");
    assert!(text.contains("sfly-late@dev"), "{text}");
    assert!(home.join("venv/bin/python").exists());
}
