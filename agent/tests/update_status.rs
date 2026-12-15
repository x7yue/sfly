//! 切入点 B（Agent 一侧）：版本与控制面不一致时的上报：目标版本相同时不更新、`--no-auto-update` 的几种写法、
//! 二进制不在 `SFLY_HOME/bin` 或目录不可写时要求手动升级（ADR 0014）。

mod support;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;

use sfly_agent::proto::{AgentUpdate, AgentUpdateState};

use support::FakeControlPlane;
use support::update::{Start, agent, control_plane, install_into, scratch, update_after};

async fn manual_upgrade(cp: &FakeControlPlane) -> AgentUpdate {
    cp.update_status("manual upgrade required", |u| {
        u.state() == AgentUpdateState::ManualUpgradeRequired
    })
    .await
}

#[tokio::test]
async fn version_override_is_reported_and_matching_version_needs_no_update() {
    let dir = scratch();
    let cp = control_plane("1.0.0").await;
    let _agent = agent(Path::new(env!("CARGO_BIN_EXE_sfly-agent")), dir.path(), &cp).start();

    assert_eq!(cp.hello(0).await.agent_version, "1.0.0");
    let update = cp.update_status("update status", |_| true).await;
    assert_eq!(update.state(), AgentUpdateState::None);
}

#[tokio::test]
async fn no_auto_update_reports_manual_upgrade_required() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let cp = control_plane("2.0.0").await;
    let _agent = agent(&exe, &home, &cp).arg("--no-auto-update").start();

    let update = manual_upgrade(&cp).await;
    assert!(update.reason.contains("--no-auto-update"), "{update:?}");
}

#[tokio::test]
async fn no_auto_update_can_come_from_agent_env() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    std::fs::write(home.join("agent.env"), "SFLY_NO_AUTO_UPDATE=1\n").unwrap();
    let cp = control_plane("2.0.0").await;
    let _agent = agent(&exe, &home, &cp).start();

    let update = manual_upgrade(&cp).await;
    assert!(update.reason.contains("--no-auto-update"), "{update:?}");
}

#[tokio::test]
async fn no_auto_update_accepts_boolish_values_from_the_environment_and_agent_env() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let cp = control_plane("2.0.0").await;
    for (n, value) in ["1", "YES", "true"].into_iter().enumerate() {
        let at = cp.received().len();
        let mut agent = agent(&exe, &home, &cp)
            .env("SFLY_NO_AUTO_UPDATE", value)
            .start();
        let (update, _) = update_after(&cp, "update status", at, |_| true).await;
        agent.kill().await.unwrap();
        assert_eq!(
            update.state(),
            AgentUpdateState::ManualUpgradeRequired,
            "SFLY_NO_AUTO_UPDATE={value} ({n}): {update:?}"
        );
    }
    // 0 / no / false 与没有设置一样：照常自更新（这里控制面没有提供二进制，上报「更新失败」）。
    for (key, value) in [("env", "0"), ("file", "No"), ("env", "false")] {
        let at = cp.received().len();
        let mut command = agent(&exe, &home, &cp);
        if key == "env" {
            command.env("SFLY_NO_AUTO_UPDATE", value);
        } else {
            std::fs::write(
                home.join("agent.env"),
                format!("SFLY_NO_AUTO_UPDATE={value}\n"),
            )
            .unwrap();
        }
        let mut agent = command.start();
        let (update, _) = update_after(&cp, "update status", at, |_| true).await;
        agent.kill().await.unwrap();
        let _ = std::fs::remove_file(home.join("agent.env"));
        assert_eq!(
            update.state(),
            AgentUpdateState::Failed,
            "SFLY_NO_AUTO_UPDATE={value} ({key}): {update:?}"
        );
    }
}

#[tokio::test]
async fn binary_outside_sfly_home_bin_reports_manual_upgrade_required() {
    let dir = scratch();
    let cp = control_plane("2.0.0").await;
    // cargo 构建产物不在 SFLY_HOME/bin 下。
    let _agent = agent(Path::new(env!("CARGO_BIN_EXE_sfly-agent")), dir.path(), &cp).start();

    let update = manual_upgrade(&cp).await;
    assert!(update.reason.contains("不在"), "{update:?}");
    assert!(
        update
            .reason
            .contains(&dir.path().join("bin").display().to_string()),
        "{update:?}"
    );
}

#[tokio::test]
async fn unwritable_bin_directory_reports_manual_upgrade_required() {
    if is_root() {
        eprintln!("skipped: root can write to any directory");
        return;
    }
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let bin = home.join("bin");
    /// 测试结束时（包括失败时）恢复写权限，否则临时目录删不掉。
    struct Writable<'a>(&'a Path);
    impl Drop for Writable<'_> {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o555)).unwrap();
    let _writable = Writable(&bin);
    let cp = control_plane("2.0.0").await;
    let mut agent = agent(&exe, &home, &cp).start();

    let update = manual_upgrade(&cp).await;
    agent.kill().await.unwrap();
    assert!(update.reason.contains("不可写"), "{update:?}");
    assert!(
        update.reason.contains(&bin.display().to_string()),
        "{update:?}"
    );
}

fn is_root() -> bool {
    let output = std::process::Command::new("id").arg("-u").output().unwrap();
    String::from_utf8_lossy(&output.stdout).trim() == "0"
}
