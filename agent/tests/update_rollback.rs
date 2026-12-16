//! 切入点 B（Agent 一侧）：新版本的试用与回滚（#64）：新版本从读取配置开始，到握手成功、环境准备完成之前失败都计一次失败，
//! 连续 3 次后恢复旧版本并记为坏版本；控制面不可达不算失败，被明确拒绝算失败（#492、ADR 0014）。

mod support;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::time::Duration;

use serde_json::json;
use sfly_agent::AGENT_VERSION;
use sfly_agent::proto::{AgentUpdateState, agent_message};

use support::packages::{HttpFixture, sha256_hex};
use support::update::{
    BINARY_PATH, Start, agent_at, control_plane, install_into, new_binary, offer_binary,
    original_binary, panic_with_scene, scene, scratch, update_after,
};
use support::{FakeControlPlane, WAIT, stub_task, stub_venv, wait_for_path, wait_until};

// ---- 新版本的试用与回滚（#64）----
//
// 这些测试不用版本覆盖：旧版本就是这个二进制（上报真实版本 AGENT_VERSION），控制面的目标版本是 NEW_VERSION，
// 「新版本」是末尾追加了字节的同一个二进制（上报的也是 AGENT_VERSION）。Agent 按 sha256 认出自己是刚替换上、
// 还在试用的新版本；回滚后恢复的旧版本如实上报 AGENT_VERSION，与目标版本 NEW_VERSION 不一致。

/// 回滚测试里控制面的目标版本。
const NEW_VERSION: &str = "9.9.9";

/// 上报真实版本的 Agent；名称写在 `agent.env` 里（[`write_config`]），不在命令行上。
fn real_agent(program: &Path, home: &Path, cp: &FakeControlPlane) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(program);
    command
        .env("SFLY_HOME", home)
        .args(["--server", &cp.url, "--uv", "uv"])
        .arg("--venv")
        .arg(stub_venv())
        .arg("--work-dir")
        .arg(home.join("work"))
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true);
    command
}

/// 写入 `agent.env`：Agent 名称。
fn write_config(home: &Path) {
    std::fs::write(home.join("agent.env"), "SFLY_AGENT_NAME=agent-update\n").unwrap();
}

/// 等 Agent 进程退出，返回退出码。
async fn exit_code(child: &mut tokio::process::Child) -> Option<i32> {
    tokio::time::timeout(WAIT, child.wait())
        .await
        .expect("Agent 退出")
        .unwrap()
        .code()
}

/// 旧版本（`start`）连上版本一致的控制面后，先执行 `meanwhile`（旧版本已经读过配置），
/// 再让控制面升级到 [`NEW_VERSION`]、提供新版本二进制并断开：旧版本重连后下载、替换并 execve 新版本。
async fn upgrade_while_running(
    cp: &FakeControlPlane,
    http: &HttpFixture,
    mut start: tokio::process::Command,
    meanwhile: impl FnOnce(),
) -> tokio::process::Child {
    let child = start.start();
    cp.hello(0).await;
    meanwhile();
    let new = new_binary();
    offer_binary(cp, http, new.clone(), &sha256_hex(&new), Duration::ZERO);
    cp.set_target_version(NEW_VERSION);
    cp.end_session();
    child
}

/// 「启动即退出」的新版本：旧版本启动后删掉 `agent.env`（没有了必填的名称），新版本解析参数时就退出，
/// 而试运行 `--version` 照常通过。新版本共退出 3 次（execve 后 1 次，systemd 重启 2 次）；
/// 恢复配置后第 4 次启动时回滚，返回恢复后的旧版本进程。
async fn roll_back_a_new_version_that_cannot_start(
    cp: &FakeControlPlane,
    http: &HttpFixture,
    home: &Path,
) -> tokio::process::Child {
    let exe = install_into(home);
    write_config(home);
    let env = home.join("agent.env");
    let mut old = upgrade_while_running(cp, http, real_agent(&exe, home, cp), || {
        std::fs::remove_file(&env).unwrap();
    })
    .await;
    let code = exit_code(&mut old).await;
    assert_ne!(code, Some(0), "新版本读取配置就退出");
    assert_eq!(std::fs::read(&exe).unwrap(), new_binary(), "替换成了新版本");
    for _ in 0..2 {
        let code = exit_code(&mut real_agent(&exe, home, cp).start()).await;
        assert_ne!(code, Some(0));
        assert_eq!(std::fs::read(&exe).unwrap(), new_binary(), "还没有回滚");
    }
    write_config(home);
    real_agent(&exe, home, cp).start()
}

/// 已收到的 Hello 里的版本号。
fn hello_versions(cp: &FakeControlPlane) -> Vec<String> {
    cp.received()
        .into_iter()
        .filter_map(|m| match m.body {
            Some(agent_message::Body::Hello(h)) => Some(h.agent_version),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_new_version_that_exits_while_reading_its_configuration_is_rolled_back_after_three_failures()
 {
    let dir = scratch();
    let home = dir.path().join("home");
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;

    let mut restored = roll_back_a_new_version_that_cannot_start(&cp, &http, &home).await;

    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains(NEW_VERSION), "{failed:?}");
    assert!(failed.reason.contains("3 次"), "{failed:?}");
    assert!(
        failed.reason.contains(&format!("恢复到 {AGENT_VERSION}")),
        "{failed:?}"
    );
    assert_eq!(
        std::fs::read(home.join("bin/sfly-agent")).unwrap(),
        original_binary(),
        "恢复了旧版本"
    );
    assert!(restored.try_wait().unwrap().is_none(), "旧版本在运行");
    // 新版本一次也没有连上控制面（两次是控制面升级前后的旧版本，最后是恢复的旧版本；版本不一致，控制面不派任务）。
    assert_eq!(hello_versions(&cp).len(), 3);
}

/// 只对新版本坏掉的 uv：父进程（Agent）的二进制是新版本时 `uv --version` 失败；`self update` 直接成功，
/// 其余转给测试机的 uv。
fn uv_broken_for_the_new_version(path: &Path) {
    let output = std::process::Command::new("sh")
        .args(["-c", "command -v uv"])
        .output()
        .unwrap();
    let uv = String::from_utf8(output.stdout).unwrap();
    std::fs::write(
        path,
        format!(
            "#!/bin/sh\n\
             if [ \"$(stat -L -c %s /proc/$PPID/exe)\" = '{new}' ]; then echo 'uv: broken' >&2; exit 1; fi\n\
             [ \"$1 $2\" = 'self update' ] && exit 0\n\
             exec '{uv}' \"$@\"\n",
            new = new_binary().len(),
            uv = uv.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test]
async fn a_new_version_whose_environment_cannot_be_prepared_exits_to_be_restarted_and_is_rolled_back()
 {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    // Agent 管理的 uv（不指定 --uv）：SFLY_HOME/bin/uv。
    uv_broken_for_the_new_version(&home.join("bin/uv"));
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;
    let managing_uv = || {
        let mut command = tokio::process::Command::new(&exe);
        command
            .env("SFLY_HOME", &home)
            .env_remove("SFLY_UV")
            .args(["--server", &cp.url, "--name", "agent-update"])
            .arg("--venv")
            .arg(stub_venv())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true);
        command
    };

    let mut old = upgrade_while_running(&cp, &http, managing_uv(), || {}).await;

    // 试用中的新版本连上了控制面，但环境准备失败：计一次失败，以 systemd 会重启的退出码退出（不是 78）。
    assert_eq!(exit_code(&mut old).await, Some(1), "新版本环境准备失败");
    assert_eq!(std::fs::read(&exe).unwrap(), new_binary());
    for _ in 0..2 {
        assert_eq!(exit_code(&mut managing_uv().start()).await, Some(1));
    }

    // 第 4 次启动时恢复旧版本：它的环境照常可用，上报「更新失败」。
    let at = cp.received().len();
    let _restored = managing_uv().start();
    let (failed, _) = update_after(&cp, "update failed", at, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("3 次"), "{failed:?}");
    assert_eq!(
        std::fs::read(&exe).unwrap(),
        original_binary(),
        "恢复了旧版本"
    );
}

#[tokio::test]
async fn a_bad_version_is_retried_only_after_the_target_version_changes() {
    let dir = scratch();
    let home = dir.path().join("home");
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;
    let _restored = roll_back_a_new_version_that_cannot_start(&cp, &http, &home).await;
    update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    let reconnect = |cp: &FakeControlPlane| {
        let at = cp.received().len();
        cp.end_session();
        at
    };

    // 重连后目标仍是坏版本：只上报「更新失败」，不再下载、不再替换。
    let at = reconnect(&cp);
    let (failed, _) = update_after(&cp, "still failed", at, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("3 次"), "{failed:?}");
    assert_eq!(http.count(BINARY_PATH), 1, "没有再下载坏版本");
    assert_eq!(
        std::fs::read(home.join("bin/sfly-agent")).unwrap(),
        original_binary()
    );

    // 控制面换了目标版本：重新尝试（这个二进制的 sha256 不对，下载校验后失败）。
    let other = "/agent/binaries/other/sfly-agent";
    let url = http.put_with(
        other,
        new_binary(),
        "application/octet-stream",
        Duration::ZERO,
    );
    cp.set_agent_binary(&url, &"0".repeat(64));
    cp.set_target_version("7.7.7");
    let at = reconnect(&cp);
    let (retried, _) = update_after(&cp, "retry the new target", at, |u| {
        u.state() == AgentUpdateState::Failed && u.reason.contains("sha256")
    })
    .await;
    assert!(!retried.reason.contains("连续"), "{retried:?}");
    assert_eq!(http.count(other), 1, "下载了新的目标版本");

    // 控制面回到与 Agent 一致的版本：坏版本的记录清除，之后目标再变成那个版本时重新尝试。
    let new = new_binary();
    offer_binary(&cp, &http, new.clone(), &sha256_hex(&new), Duration::ZERO);
    cp.set_target_version(AGENT_VERSION);
    let at = reconnect(&cp);
    update_after(&cp, "no update needed", at, |u| {
        u.state() == AgentUpdateState::None
    })
    .await;
    cp.set_target_version(NEW_VERSION);
    let at = reconnect(&cp);
    update_after(&cp, "retry the bad version", at, |u| {
        u.state() == AgentUpdateState::Downloading
    })
    .await;
}

#[tokio::test]
async fn a_new_version_that_connects_but_fails_the_handshake_three_times_is_rolled_back() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;
    write_config(&home);
    // 会话 0、1 是控制面升级前后的旧版本，2–4 是新版本：连得上，握手失败。
    cp.reject_hellos_in(2..=4);
    let mut child = upgrade_while_running(&cp, &http, real_agent(&exe, &home, &cp), || {}).await;
    let pid = child.id();

    // 新版本握手失败 3 次后在同一个进程里恢复旧版本。
    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("3 次"), "{failed:?}");
    assert_eq!(
        hello_versions(&cp).len(),
        6,
        "旧版本 2 次、新版本 3 次、恢复的旧版本"
    );
    assert!(child.try_wait().unwrap().is_none(), "Agent 没有退出");
    assert_eq!(child.id(), pid);
    assert_eq!(std::fs::read(&exe).unwrap(), original_binary());
}

#[tokio::test]
async fn when_execve_fails_the_old_version_is_restored_and_the_agent_exits_with_manual_steps() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;
    write_config(&home);
    let mut child = real_agent(&exe, &home, &cp)
        .stderr(std::process::Stdio::piped())
        .start();
    cp.hello(0).await;
    let (ready, release) = (dir.path().join("ready"), dir.path().join("release"));
    cp.assign(stub_task(
        "task-gate",
        "gate",
        json!({ "ready_file": ready, "release_file": release }),
    ))
    .await;
    wait_for_path(&ready).await;

    // 「新版本」是一个脚本：试运行时解释器还在，等任务期间被删掉，于是 execve 失败（ENOENT）。
    let interpreter = dir.path().join("interpreter");
    std::fs::copy("/bin/sh", &interpreter).unwrap();
    let script = format!("#!{}\necho sfly-agent 9.9.9\n", interpreter.display()).into_bytes();
    offer_binary(
        &cp,
        &http,
        script.clone(),
        &sha256_hex(&script),
        Duration::ZERO,
    );
    cp.set_target_version(NEW_VERSION);
    cp.end_session();
    update_after(&cp, "waiting for tasks", 0, |u| {
        u.state() == AgentUpdateState::WaitingForTasks
    })
    .await;
    std::fs::remove_file(&interpreter).unwrap();
    std::fs::write(&release, "").unwrap();

    // 标准错误不多（放得进管道缓冲区），退出后再读。
    let (status, stderr) = tokio::time::timeout(WAIT, async {
        let status = child.wait().await.unwrap();
        let mut stderr = String::new();
        tokio::io::AsyncReadExt::read_to_string(child.stderr.as_mut().unwrap(), &mut stderr)
            .await
            .unwrap();
        (status, stderr)
    })
    .await
    .expect("Agent 退出");
    assert!(!status.success(), "{status:?}");
    assert!(stderr.contains("执行新版本"), "{stderr}");
    assert!(stderr.contains("手动处理"), "{stderr}");
    assert_eq!(
        std::fs::read(&exe).unwrap(),
        original_binary(),
        "恢复了旧版本"
    );

    // systemd 拉起恢复的旧版本：上报「更新失败」，不再尝试这个版本。
    let at = cp.received().len();
    let _agent = real_agent(&exe, &home, &cp).start();
    let (failed, _) = update_after(&cp, "update failed", at, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("执行新版本"), "{failed:?}");
    let downloads = http.count(BINARY_PATH);
    // 断言语义不变（仍要求恰好 1 次），只是失配时把现场拼进 panic 信息。
    if downloads != 1 {
        let scene = scene(
            dir.path(),
            &home,
            &cp,
            Some(&http),
            &[("已捕获的 Agent 标准错误全文", &stderr)],
        );
        panic_with_scene(
            &format!("下载 {BINARY_PATH} 的次数期望 1，实际 {downloads}"),
            "when_execve_fails_the_old_version_is_restored_and_the_agent_exits_with_manual_steps",
            scene,
        );
    }
}

/// 等 Agent 的标准错误里出现包含 `text` 的一行。
async fn stderr_line(child: &mut tokio::process::Child, text: &str) {
    use tokio::io::AsyncBufReadExt as _;

    let mut lines = tokio::io::BufReader::new(child.stderr.take().unwrap()).lines();
    let found = tokio::time::timeout(WAIT, async {
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.contains(text) {
                return;
            }
        }
        panic!("Agent 退出了，没有输出「{text}」");
    })
    .await;
    assert!(found.is_ok(), "等「{text}」超时");
}

#[tokio::test]
async fn starts_failing_because_the_control_plane_is_unreachable_are_not_counted() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;

    // 旧版本更新到新版本，新版本第一次启动就退出（没有名称）：计 1 次。
    write_config(&home);
    let env = home.join("agent.env");
    let mut old = upgrade_while_running(&cp, &http, real_agent(&exe, &home, &cp), || {
        std::fs::remove_file(&env).unwrap();
    })
    .await;
    assert_ne!(exit_code(&mut old).await, Some(0));
    assert_eq!(std::fs::read(&exe).unwrap(), new_binary());
    write_config(&home);

    // 控制面不可达：新版本反复启动（每次连接失败后被杀掉、重新启动），都不计入失败次数。
    let unreachable = {
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", probe.local_addr().unwrap())
    };
    for _ in 0..4 {
        let mut child = agent_at(&exe, &home, &unreachable, None)
            .stderr(std::process::Stdio::piped())
            .start();
        stderr_line(&mut child, "cannot connect").await;
        child.kill().await.unwrap();
    }

    // 控制面恢复：新版本握手成功，没有回滚（回滚发生在连接之前）。
    let sessions = hello_versions(&cp).len();
    let _agent = real_agent(&exe, &home, &cp).start();
    cp.hello(sessions).await;
    assert_eq!(std::fs::read(&exe).unwrap(), new_binary(), "没有回滚");
    assert!(home.join("bin/sfly-agent.prev").exists());
}

/// 试用中的新版本被控制面明确拒绝（凭据无效、被停用……，#492）：算新版本的失败，和连上控制面却握手失败一样。
/// 自更新在旧版本握手成功之后才开始，所以新版本一启动就被拒绝多半是它自己的毛病（握手写错了、没带上凭据）；
/// 不算的话它永远不回滚，也收不到修好的下一个版本。连续 [`MAX_ATTEMPTS`] 次之后在同一个进程里回滚到旧版本；
/// 回滚之后的旧版本被拒绝时不退出，退避重试（不在试用中），管理员改好之后连上，并上报「更新失败」。
#[tokio::test]
async fn a_new_version_rejected_by_the_control_plane_counts_as_a_failure_and_is_rolled_back() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane("").await;

    // 旧版本更新到新版本，新版本第一次启动就退出（没有名称）：计 1 次。
    write_config(&home);
    let env = home.join("agent.env");
    let mut old = upgrade_while_running(&cp, &http, real_agent(&exe, &home, &cp), || {
        std::fs::remove_file(&env).unwrap();
    })
    .await;
    assert_ne!(exit_code(&mut old).await, Some(0));
    assert_eq!(std::fs::read(&exe).unwrap(), new_binary());
    write_config(&home);

    // 控制面拒绝每一条连接（退避改成 50 毫秒起）：新版本被拒绝 2 次，各计 1 次失败，连同前面的 1 次共 3 次，
    // 之后在同一个进程里回滚到旧版本。
    let sessions = hello_versions(&cp).len();
    cp.reject_every_connection(tonic::Code::PermissionDenied, "Agent 被停用");
    let mut child = real_agent(&exe, &home, &cp)
        .env("SFLY_REJECTED_RETRY_MIN_MS", "50")
        .env("SFLY_REJECTED_RETRY_MAX_MS", "100")
        .env("SFLY_REJECTED_RETRY_JITTER", "0")
        .start();
    let pid = child.id();
    wait_until("回滚到旧版本", || {
        std::fs::read(&exe).is_ok_and(|bytes| bytes == original_binary())
    })
    .await;

    // 旧版本也被拒绝：不退出，继续退避重试（Agent 进程还是原来那个，execve 没有换进程）。
    let rejected_before = cp.rejection_times().len();
    wait_until("旧版本被拒绝并重试", || {
        cp.rejection_times().len() >= rejected_before + 3
    })
    .await;
    assert!(child.try_wait().unwrap().is_none(), "没有退出");
    assert_eq!(child.id(), pid);

    // 管理员改好：旧版本连上，上报「更新失败」。
    cp.stop_rejecting();
    cp.hello(sessions).await;
    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains(NEW_VERSION), "{failed:?}");
    assert!(failed.reason.contains("3 次"), "{failed:?}");
    assert_eq!(std::fs::read(&exe).unwrap(), original_binary());
}
