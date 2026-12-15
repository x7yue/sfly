//! 切入点 B（Agent 一侧）：自更新失败时旧版本照常运行：sha256 不符、下载超时、试运行 `--version` 失败、
//! 提供的还是正在运行的二进制（否则会反复 execve 自己）（ADR 0014）。

mod support;

use std::path::Path;
use std::time::Duration;

use serde_json::json;
use sfly_agent::AGENT_VERSION;
use sfly_agent::proto::{AgentUpdateState, TaskStatus};

use support::packages::{HttpFixture, sha256_hex};
use support::update::{
    BINARY_PATH, Start, agent, agent_as, bin_entries, control_plane, hello_as, install_into,
    new_binary, offer_binary, original_binary, scratch, update_after,
};
use support::{FakeControlPlane, stub_task};

#[tokio::test]
async fn sha256_mismatch_keeps_the_old_version_and_reports_failure() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane(AGENT_VERSION).await;
    offer_binary(&cp, &http, new_binary(), &"0".repeat(64), Duration::ZERO);
    let _agent = agent_as(&exe, &home, &cp, "0.0.0").start();

    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("sha256"), "{failed:?}");
    assert_old_version_keeps_running(&cp, &home, &exe).await;
}

#[tokio::test]
async fn a_stalled_download_times_out_reports_failure_and_is_retried_on_the_next_welcome() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane(AGENT_VERSION).await;
    // 第一次下载卡住（过很久才回响应），之后的下载正常。
    let new = new_binary();
    offer_binary(
        &cp,
        &http,
        new.clone(),
        &sha256_hex(&new),
        Duration::from_secs(30),
    );
    let _agent = agent_as(&exe, &home, &cp, "0.0.0")
        .args(["--update-read-timeout", "1"])
        .start();

    let (failed, _) = update_after(&cp, "download timed out", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("下载 Agent 二进制"), "{failed:?}");
    assert_eq!(std::fs::read(&exe).unwrap(), original_binary());

    // 下一次 Welcome 重新下载（下载失败不是坏版本），这次顺利替换。
    cp.end_session();
    hello_as(&cp, "agent-update", AGENT_VERSION).await;
    assert_eq!(std::fs::read(&exe).unwrap(), new);
    assert_eq!(http.count(BINARY_PATH), 2);
}

#[tokio::test]
async fn a_binary_that_fails_its_trial_run_is_not_installed() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    let cp = control_plane(AGENT_VERSION).await;
    let broken = b"#!/bin/sh\necho 'cannot start' >&2\nexit 3\n".to_vec();
    let sha256 = sha256_hex(&broken);
    offer_binary(&cp, &http, broken, &sha256, Duration::ZERO);
    let _agent = agent_as(&exe, &home, &cp, "0.0.0").start();

    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("--version"), "{failed:?}");
    assert!(failed.reason.contains("cannot start"), "{failed:?}");
    assert_old_version_keeps_running(&cp, &home, &exe).await;
}

#[tokio::test]
async fn a_target_binary_that_is_the_running_binary_is_not_reexecuted_in_a_loop() {
    let dir = scratch();
    let home = dir.path().join("home");
    let exe = install_into(&home);
    let http = HttpFixture::start().await;
    // 控制面提供的就是正在运行的二进制，而它的版本不是目标版本：execve 后还会不一致。
    let cp = control_plane("2.0.0").await;
    let running = original_binary();
    offer_binary(
        &cp,
        &http,
        running.clone(),
        &sha256_hex(&running),
        Duration::ZERO,
    );
    let _agent = agent(&exe, &home, &cp).start();

    let (failed, _) = update_after(&cp, "update failed", 0, |u| {
        u.state() == AgentUpdateState::Failed
    })
    .await;
    assert!(failed.reason.contains("2.0.0"), "{failed:?}");
    assert_old_version_keeps_running(&cp, &home, &exe).await;
}

/// 更新失败后：二进制没动、没有留下临时文件，旧版本照常连着控制面执行任务。
async fn assert_old_version_keeps_running(cp: &FakeControlPlane, home: &Path, exe: &Path) {
    assert_eq!(std::fs::read(exe).unwrap(), original_binary());
    assert_eq!(bin_entries(home), ["sfly-agent"]);
    cp.assign(stub_task("task-after", "echo", json!({ "text": "hi" })))
        .await;
    let (result, session) = cp.result("task-after").await;
    assert_eq!(result.status(), TaskStatus::Success, "{result:?}");
    assert_eq!(session, 0, "没有重新启动");
}
