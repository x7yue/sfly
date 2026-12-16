//! 自更新相关的测试支撑：以指定版本启动 Agent、让假控制面提供二进制下载、等到特定的更新状态。
//! 更新分成几个测试文件（#1026），共用的辅助放在这里。

use std::path::{Path, PathBuf};
use std::time::Duration;

use sfly_agent::proto::{AgentMessage, AgentUpdate, Hello, agent_message};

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
        // 标准错误写进文件：偶发失败时现场（[`scene`]）要能读到全文。之后的 `.stderr(Stdio::piped())`
        // 会覆盖它（`update_rollback.rs` 的 execve 用例自己接管道），不受影响。
        .stderr(stderr_file(home))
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

/// Agent 标准错误的去向：[`agent_at`] 把它重定向到 `home/agent-stderr.log`，偶发失败时 [`scene`] 读全文。
/// 追加写：一个测试里多次启动 Agent 时几次的输出都在。
pub fn stderr_file(home: &Path) -> std::process::Stdio {
    std::fs::create_dir_all(home).unwrap();
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("agent-stderr.log"))
        .unwrap();
    std::process::Stdio::from(file)
}

/// 偶发失败的现场：假控制面收到的全部消息（相对首条的时间与会话号）、`home/work` 与
/// `home/work/task-long` 的目录内容、`ready` 与 `report` 是否存在、Agent 的标准错误（最后 64 KiB），
/// 给了 `http` 时再加 HTTP 请求列表，`extra` 是额外的「标题 + 内容」段落。
///
/// 只在断言即将失败时调用：它会读目录、读文件，每次运行都拼会改变时序，可能把偶发掩掉。
pub fn scene(
    dir: &Path,
    home: &Path,
    cp: &FakeControlPlane,
    http: Option<&HttpFixture>,
    extra: &[(&str, &str)],
) -> String {
    scene_of(&cp.received_with_session(), dir, home, http, extra)
}

/// 同 [`scene`]，只是消息由调用方给出（诊断本身的用例不用真的连一个 Agent）。
pub fn scene_of(
    received: &[Received],
    dir: &Path,
    home: &Path,
    http: Option<&HttpFixture>,
    extra: &[(&str, &str)],
) -> String {
    use std::fmt::Write as _;

    let mut out = String::new();
    let _ = writeln!(out, "scratch: {}", dir.display());
    for name in ["ready", "report"] {
        let path = dir.join(name);
        let _ = match std::fs::symlink_metadata(&path) {
            Ok(meta) => writeln!(
                out,
                "{name}（{}）：存在，{} 字节",
                path.display(),
                meta.len()
            ),
            Err(error) => writeln!(out, "{name}（{}）：不存在（{error}）", path.display()),
        };
    }
    for path in [home.join("work"), home.join("work/task-long")] {
        let _ = writeln!(out, "目录 {}：", path.display());
        match std::fs::read_dir(&path) {
            Ok(entries) => {
                let mut names: Vec<String> = entries
                    .map(|entry| entry.map(|e| e.file_name().to_string_lossy().into_owned()))
                    .collect::<Result<_, _>>()
                    .unwrap_or_else(|error| vec![format!("（读取失败：{error}）")]);
                names.sort();
                if names.is_empty() {
                    let _ = writeln!(out, "  （空）");
                }
                for name in names {
                    let _ = writeln!(out, "  {name}");
                }
            }
            Err(error) => {
                let _ = writeln!(out, "  读取失败：{error}");
            }
        }
    }

    let _ = writeln!(out, "假控制面收到的消息（{} 条）：", received.len());
    let first = received.first().map(|r| r.at);
    for (i, r) in received.iter().enumerate() {
        let relative = first.map_or(Duration::ZERO, |first| r.at.duration_since(first));
        let _ = writeln!(
            out,
            "  #{i} +{} ms 会话 {}：{}",
            relative.as_millis(),
            r.session,
            describe(&r.message)
        );
    }

    let log = home.join("agent-stderr.log");
    match std::fs::read(&log) {
        Ok(bytes) => {
            // 大 panic 信息会爆：最多带最后 64 KiB，从截断处之后的第一个换行开始，免得半行。
            const LIMIT: usize = 64 * 1024;
            let total = bytes.len();
            let start = if total > LIMIT {
                let cut = total - LIMIT;
                bytes[cut..]
                    .iter()
                    .position(|&b| b == b'\n')
                    .map_or(cut, |i| cut + i + 1)
            } else {
                0
            };
            let text = String::from_utf8_lossy(&bytes[start..]);
            if start == 0 {
                let _ = writeln!(
                    out,
                    "Agent 标准错误全文（{}，{total} 字节）：",
                    log.display()
                );
            } else {
                let _ = writeln!(
                    out,
                    "Agent 标准错误（{}）只显示最后 {} 字节，文件共 {total} 字节：",
                    log.display(),
                    total - start
                );
            }
            let _ = writeln!(out, "{text}");
        }
        Err(error) => {
            let _ = writeln!(
                out,
                "Agent 标准错误（{}）：读取失败：{error}",
                log.display()
            );
        }
    }

    for (title, body) in extra {
        let _ = writeln!(out, "{title}：");
        let _ = writeln!(out, "{body}");
    }

    if let Some(http) = http {
        let requests = http.requests();
        let _ = writeln!(out, "HTTP 请求（{} 次）：", requests.len());
        for (i, path) in requests.iter().enumerate() {
            let _ = writeln!(out, "  #{i} {path}");
        }
        let _ = writeln!(out, "其中 {}：{} 次", BINARY_PATH, http.count(BINARY_PATH));
    }
    out
}

/// 把 [`scene`] 的内容另存一份到 `CARGO_TARGET_TMPDIR/update-diagnostics/` 并返回路径。
/// scratch 是 `TempDir`，panic 展开时连同里面的目录一起删掉，所以现场要同时留在 panic 信息里和构建目录下。
pub fn save_scene(test: &str, scene: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("update-diagnostics");
    std::fs::create_dir_all(&dir).unwrap();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let path = dir.join(format!("{test}-{stamp}-{}.txt", std::process::id()));
    std::fs::write(&path, scene).unwrap();
    path
}

/// 断言失配时带着现场 panic：`if actual != expected { panic_with_scene(…) }`。
/// 不改断言语义，只是把失败信息换成能看出发生了什么的内容。
pub fn panic_with_scene(what: &str, test: &str, scene: String) -> ! {
    let path = save_scene(test, &scene);
    panic!("{what}\n现场另存于 {}：\n{scene}", path.display())
}

/// 一条 Agent 消息的一行摘要（[`scene`] 的列表用）。
fn describe(message: &AgentMessage) -> String {
    fn tasks(tasks: &[sfly_agent::proto::RunningTask]) -> Vec<&str> {
        tasks.iter().map(|t| t.task_id.as_str()).collect()
    }
    match &message.body {
        None => "（没有内容）".to_string(),
        Some(agent_message::Body::Hello(hello)) => {
            format!(
                "Hello {} 版本 {} 任务 {:?}",
                hello.name,
                hello.agent_version,
                tasks(&hello.running_tasks)
            )
        }
        Some(agent_message::Body::Heartbeat(heartbeat)) => {
            let update = match &heartbeat.update {
                None => "无更新状态".to_string(),
                Some(update) => format!(
                    "更新 {:?} remaining {} reason {:?}",
                    update.state(),
                    update.remaining_tasks,
                    update.reason
                ),
            };
            format!(
                "Heartbeat 任务 {:?} {update}",
                tasks(&heartbeat.running_tasks)
            )
        }
        Some(agent_message::Body::Started(started)) => format!("TaskStarted {}", started.task_id),
        Some(agent_message::Body::Logs(batch)) => {
            format!("Logs {}（{} 行）", batch.task_id, batch.lines.len())
        }
        Some(agent_message::Body::Progress(progress)) => {
            format!("Progress {} 当前 {}", progress.task_id, progress.current)
        }
        Some(agent_message::Body::Result(result)) => {
            format!(
                "Result {} {:?} attempt {}",
                result.task_id,
                result.status(),
                result.attempt
            )
        }
        Some(agent_message::Body::Install(status)) => format!(
            "Install {}@{} {:?}",
            status.package,
            status.version,
            status.state()
        ),
        Some(agent_message::Body::Metrics(batch)) => {
            format!("Metrics {}（{} 个点）", batch.task_id, batch.points.len())
        }
        Some(agent_message::Body::Notification(notification)) => {
            format!("Notification {}", notification.task_id)
        }
        Some(agent_message::Body::ActionSummary(summary)) => {
            format!("ActionSummary {}", summary.task_id)
        }
        Some(agent_message::Body::Actions(batch)) => {
            format!("Actions {}（{} 个事件）", batch.task_id, batch.events.len())
        }
        Some(agent_message::Body::DevPackages(packages)) => {
            format!("DevPackages {} 个", packages.packages.len())
        }
        Some(agent_message::Body::HostSnapshot(_)) => "HostSnapshot".to_string(),
    }
}
