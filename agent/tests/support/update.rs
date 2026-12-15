//! 自更新相关的测试支撑：以指定版本启动 Agent、让假控制面提供二进制下载、等到特定的更新状态。
//! 更新分成几个测试文件（#1026），共用的辅助放在这里。

use std::path::{Path, PathBuf};
use std::time::Duration;

use sfly_agent::proto::{AgentUpdate, Hello, agent_message};

use super::packages::HttpFixture;
use super::{FakeControlPlane, Received, stub_venv};

/// 以 `program`（真实 Agent 二进制或它的副本）启动 Agent，SFLY_HOME 为 `home`，上报版本 1.0.0。
pub fn agent(program: &Path, home: &Path, cp: &FakeControlPlane) -> tokio::process::Command {
    agent_as(program, home, cp, "1.0.0")
}

/// 同 [`agent`]，上报版本 `version`。
pub fn agent_as(
    program: &Path,
    home: &Path,
    cp: &FakeControlPlane,
    version: &str,
) -> tokio::process::Command {
    agent_at(program, home, &cp.url, Some(version))
}

/// 连接 `server` 的 Agent；`version` 为 None 时上报真实版本（[`AGENT_VERSION`]）。
pub fn agent_at(
    program: &Path,
    home: &Path,
    server: &str,
    version: Option<&str>,
) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(program);
    command
        .env("SFLY_HOME", home)
        .args(["--server", server, "--name", "agent-update", "--uv", "uv"])
        .arg("--venv")
        .arg(stub_venv())
        .arg("--work-dir")
        .arg(home.join("work"))
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(version) = version {
        command.args(["--version-override", version]);
    }
    command
}

pub async fn control_plane(target: &str) -> FakeControlPlane {
    let cp = FakeControlPlane::start().await;
    cp.set_target_version(target);
    cp.set_heartbeat_interval(Duration::from_millis(100));
    cp
}

/// 启动刚复制出来的二进制：并发的测试在 fork 时可能还继承着复制时的写句柄（ETXTBSY），稍后重试。
pub trait Start {
    fn start(&mut self) -> tokio::process::Child;
}

impl Start for tokio::process::Command {
    fn start(&mut self) -> tokio::process::Child {
        for _ in 0..50 {
            match self.spawn() {
                Err(error) if error.raw_os_error() == Some(26) => {
                    #[allow(clippy::disallowed_methods)]
                    // 可执行文件刚写完时 spawn 可能 ETXTBSY：隔一会儿再试
                    std::thread::sleep(Duration::from_millis(20));
                }
                spawned => return spawned.unwrap(),
            }
        }
        panic!("text file busy");
    }
}

/// 测试目录：放在构建目录下而不是 /tmp（每个测试要复制几份约 100 MB 的调试版二进制，/tmp 常是很小的 tmpfs）。
pub fn scratch() -> tempfile::TempDir {
    tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap()
}

/// 把 Agent 二进制复制到 `home/bin/sfly-agent`（install.sh 安装的位置）。
pub fn install_into(home: &Path) -> PathBuf {
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let exe = bin.join("sfly-agent");
    std::fs::copy(env!("CARGO_BIN_EXE_sfly-agent"), &exe).unwrap();
    exe
}

pub fn original_binary() -> Vec<u8> {
    std::fs::read(env!("CARGO_BIN_EXE_sfly-agent")).unwrap()
}

/// 「新版本」的 Agent 二进制：真实二进制末尾追加几个字节，能照常运行，sha256 不同。
pub fn new_binary() -> Vec<u8> {
    let mut bytes = original_binary();
    bytes.extend_from_slice(b"\nsfly-agent-test-new-version\n");
    bytes
}

pub const BINARY_PATH: &str = "/agent/binaries/new/sfly-agent";

/// 控制面提供二进制下载：在 `http` 上放 `body`（第一次下载前等待 `delay`），Welcome 给出地址和 `sha256`。
pub fn offer_binary(
    cp: &FakeControlPlane,
    http: &HttpFixture,
    body: Vec<u8>,
    sha256: &str,
    delay: Duration,
) {
    let url = http.put_with(BINARY_PATH, body, "application/octet-stream", delay);
    cp.set_agent_binary(&url, sha256);
}

/// 第 `session` 个会话（从 0 开始）里，在全部已收消息的 `after` 位置之后、满足 `pick` 的更新状态。
pub async fn update_after(
    cp: &FakeControlPlane,
    what: &str,
    after: usize,
    pick: impl Fn(&AgentUpdate) -> bool,
) -> (AgentUpdate, usize) {
    cp.wait_for(what, |all: &[Received]| {
        all.iter()
            .enumerate()
            .skip(after)
            .find_map(|(i, r)| match &r.message.body {
                Some(agent_message::Body::Heartbeat(h)) => {
                    h.update.clone().filter(|u| pick(u)).map(|u| (u, i))
                }
                _ => None,
            })
    })
    .await
}

/// 等到名为 `name`、上报版本 `version` 的 Hello。
pub async fn hello_as(cp: &FakeControlPlane, name: &str, version: &str) -> Hello {
    cp.wait_for(&format!("hello from {name} as {version}"), |all| {
        all.iter().find_map(|r| match &r.message.body {
            Some(agent_message::Body::Hello(h)) if h.name == name && h.agent_version == version => {
                Some(h.clone())
            }
            _ => None,
        })
    })
    .await
}

/// `home/bin` 下的文件名（排序）。
pub fn bin_entries(home: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(home.join("bin"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}
