//! 以子进程方式启动真实 Agent：命令与环境、时间偏移文件、被丢弃时连同子进程一起结束、标准错误的收集。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::venv::stub_venv;

/// 以子进程方式运行的真实 Agent（[`spawn_agent`]）与它的工作目录。
pub struct AgentProcess {
    pub child: AgentChild,
    pub work_dir: tempfile::TempDir,
}

/// Agent 的隐藏选项：指向 Agent 时间偏移文件（`sfly_agent::clock`）。[`spawn_agent`] 总是设置它。
pub const AGENT_TIME_OFFSET_FILE_ENV: &str = "SFLY_AGENT_TIME_OFFSET_FILE";

impl AgentProcess {
    /// 这个 Agent 的 Agent 时间偏移文件（[`spawn_agent`] 时用环境变量交给了 Agent）。
    pub fn agent_time_offset_file(&self) -> PathBuf {
        self.work_dir.path().join(AGENT_TIME_OFFSET_FILE)
    }

    /// 模拟修改这台 Agent 的系统时间：之后 Agent 读到的 Agent 时间 = 系统时间 + `offset_ms`（负数是往回拨），
    /// 立即生效，执行任务的中途也可以改。再次调用是重新设置，不是累加；0 恢复成系统时间。
    pub fn set_agent_time_offset_ms(&self, offset_ms: i64) {
        write_agent_time_offset(&self.agent_time_offset_file(), offset_ms);
    }
}

/// Agent 时间偏移文件在 [`spawn_agent`] 的工作目录里的文件名。
const AGENT_TIME_OFFSET_FILE: &str = "agent-time-offset";

/// 把偏移量（毫秒）写进 Agent 时间偏移文件：先写临时文件再改名，Agent 不会读到写了一半的内容。
/// 自己用 [`agent_command`] 启动 Agent 的测试用它，并把 [`AGENT_TIME_OFFSET_FILE_ENV`] 指向同一个文件。
pub fn write_agent_time_offset(file: &Path, offset_ms: i64) {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    std::fs::write(&tmp, offset_ms.to_string()).unwrap();
    std::fs::rename(&tmp, file).unwrap();
}

/// 测试结束时等 Agent 收到 SIGTERM 后自行退出的上限（Agent 默认的终止宽限期是 10 秒）。
const AGENT_STOP_TIMEOUT: Duration = Duration::from_secs(15);

/// 运行中的 Agent 进程（[`agent_command`] 启动，自成进程组）。被丢弃时先发 SIGTERM，让它终止手上任务的执行器
/// 后退出（执行器自成进程组，直接 SIGKILL 掉 Agent 会留下孤儿执行器，#113）；然后杀掉 Agent 的整个进程组并等它
/// 结束：Agent 准备环境时启动的 uv（下载 Python、建 venv）在这个组里，只杀 Agent 时它们成了孤儿，在测试的
/// 临时目录删掉之后还在往里写，每次运行都留下上百 MB，填满 /tmp，还占着 CPU 拖慢后面的测试。
pub struct AgentChild {
    child: tokio::process::Child,
    /// 进程组号，就是 Agent 的进程号；Agent 被 kill() 或自己退出、已经收尸后 `child.id()` 为空，组里的进程可能还在。
    group: Option<u32>,
}

impl std::ops::Deref for AgentChild {
    type Target = tokio::process::Child;
    fn deref(&self) -> &Self::Target {
        &self.child
    }
}

impl std::ops::DerefMut for AgentChild {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.child
    }
}

impl Drop for AgentChild {
    fn drop(&mut self) {
        use nix::sys::signal::{Signal, kill, killpg};
        use nix::unistd::Pid;
        let Some(group) = self.group else {
            return;
        };
        let group = Pid::from_raw(group as i32);
        let deadline = std::time::Instant::now() + AGENT_STOP_TIMEOUT;
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = kill(group, Signal::SIGTERM);
            while matches!(self.child.try_wait(), Ok(None)) && std::time::Instant::now() < deadline
            {
                #[allow(clippy::disallowed_methods)] // Drop 里不能 await：同步地等 Agent 进程退出
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let _ = killpg(group, Signal::SIGKILL);
        // 等组里的进程都结束（被杀的孤儿由 init 收尸）再让调用方删临时目录。
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while killpg(group, None).is_ok() && std::time::Instant::now() < deadline {
            #[allow(clippy::disallowed_methods)] // Drop 里不能 await：同步地等进程组都结束
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// `agent_command(...)....spawn_agent()`：启动 Agent，得到被丢弃时连同它的子进程一起结束的 [`AgentChild`]。
pub trait SpawnAgent {
    fn spawn_agent(&mut self) -> AgentChild;
}

impl SpawnAgent for tokio::process::Command {
    fn spawn_agent(&mut self) -> AgentChild {
        let child = self.spawn().expect("spawn sfly-agent");
        let group = child.id();
        AgentChild { child, group }
    }
}

pub struct AgentOptions<'a> {
    pub server: String,
    pub name: &'a str,
    pub venv: &'a Path,
    pub args: Vec<String>,
    pub env: Vec<(&'a str, &'a str)>,
    /// 把 Agent 的标准错误接成管道（[`AgentProcess::child`] 的 `stderr`）；默认继承测试进程的。
    /// 接了就要一直读，否则管道写满会卡住 Agent。
    pub pipe_stderr: bool,
}

impl<'a> AgentOptions<'a> {
    pub fn new(server: &str, name: &'a str) -> Self {
        Self {
            server: server.to_string(),
            name,
            venv: stub_venv(),
            args: Vec::new(),
            env: Vec::new(),
            pipe_stderr: false,
        }
    }
}

/// 真实 Agent 二进制的命令：`SFLY_HOME` 指向 `home`（不读开发者自己的 `~/.sfly/agent.env`），
/// 标准输出丢弃，测试结束时被杀掉。其余参数由调用方添加。
///
/// 默认 `SFLY_UV=uv`（用测试机 PATH 上的 uv，不让 Agent 去安装自己管理的 uv）；
/// 测 Agent 管理 uv 的测试用 `env_remove("SFLY_UV")` 去掉它。默认 `SFLY_LISTEN_PORT=0`（[`sfly_agent::peer`]）。
pub fn agent_command(home: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_sfly-agent"));
    command
        .env("SFLY_HOME", home)
        .env("SFLY_UV", "uv")
        // 供其它 Agent 连接的端口由系统分配：并行的测试不抢默认端口 50052。
        .env("SFLY_LISTEN_PORT", "0")
        .stdout(Stdio::null())
        // 自成进程组：测试结束时连同 Agent 启动的 uv 等子进程一起杀掉（[`AgentChild`]）。
        .process_group(0)
        .kill_on_drop(true);
    command
}

pub fn spawn_agent(options: AgentOptions<'_>) -> AgentProcess {
    let work_dir = tempfile::tempdir().unwrap();
    let mut command = agent_command(&work_dir.path().join("sfly-home"));
    command
        .arg("--server")
        .arg(&options.server)
        .arg("--name")
        .arg(options.name)
        .arg("--venv")
        .arg(options.venv)
        .arg("--work-dir")
        .arg(work_dir.path())
        .args(&options.args)
        .env(
            AGENT_TIME_OFFSET_FILE_ENV,
            work_dir.path().join(AGENT_TIME_OFFSET_FILE),
        )
        .envs(options.env.iter().copied());
    if options.pipe_stderr {
        command.stderr(Stdio::piped());
    }
    AgentProcess {
        child: command.spawn_agent(),
        work_dir,
    }
}

/// [`capture_stderr`] 收到的 Agent 标准错误：`lock()` 是已读到的行，[`CapturedStderr::end`] 是读到哪里为止。
#[derive(Clone)]
pub struct CapturedStderr {
    lines: Arc<Mutex<Vec<String>>>,
    end: Arc<Mutex<Option<Result<(), String>>>>,
}

impl CapturedStderr {
    pub fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, Vec<String>>> {
        self.lines.lock()
    }

    /// 还在读是 `None`；读到头（Agent 关掉了标准错误，一般是退出了）是 `Ok`；读出错是 `Err`（原因）。
    /// 结束之前读到的行都已经在列表里。
    pub fn end(&self) -> Option<Result<(), String>> {
        self.end.lock().unwrap().clone()
    }
}

/// 把 Agent 的标准错误（[`AgentOptions::pipe_stderr`]）一行一行收进一个列表，一直读到 Agent 退出：
/// 不读的话管道写满会让 Agent 卡住。读出错时不吞：打印出来、记成列表里的一行，并记进 [`CapturedStderr::end`]。
pub fn capture_stderr(agent: &mut AgentProcess) -> CapturedStderr {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let captured = CapturedStderr {
        lines: Arc::default(),
        end: Arc::default(),
    };
    let sink = captured.clone();
    let mut reader = BufReader::new(agent.child.stderr.take().expect("pipe_stderr")).lines();
    tokio::spawn(async move {
        let end = loop {
            match reader.next_line().await {
                Ok(Some(line)) => sink.lines.lock().unwrap().push(line),
                Ok(None) => break Ok(()),
                Err(error) => {
                    let error = format!("读 Agent 的标准错误出错：{error}");
                    eprintln!("{error}");
                    sink.lines.lock().unwrap().push(error.clone());
                    break Err(error);
                }
            }
        };
        *sink.end.lock().unwrap() = Some(end);
    });
    captured
}
