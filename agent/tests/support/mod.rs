//! 测试支撑：可编程的假控制面（真实 tonic gRPC 服务端，监听随机端口）、
//! 启动真实 Agent 二进制、准备装好桩节点包的共享 venv。
//! 各主题分在子模块里（#1026），下面 `pub use` 重导，测试里照旧写 `support::Xxx`。
#![allow(dead_code)] // 各测试文件只用到其中一部分。

pub mod agent_process;
pub mod calls;
pub mod fake_plane;
pub mod mirror;
pub mod packages;
pub mod ports;
pub mod proxy;
pub mod tickets;
pub mod update;
pub mod venv;
pub mod wait;

#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use agent_process::{
    AGENT_TIME_OFFSET_FILE_ENV, AgentChild, AgentOptions, AgentProcess, CapturedStderr, SpawnAgent,
    agent_command, capture_stderr, spawn_agent, write_agent_time_offset,
};
#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use fake_plane::{AckStream, FakeControlPlane, Received, stub_task};
#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use ports::{pick_unused_port, port_was_used_by_a_fake_control_plane, reserve_port};
#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use proxy::Proxy;
#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use venv::{credential_logging_uv, python_interpreter, python_version, repo_root, stub_venv};
#[allow(unused_imports)] // 各测试文件只用其中一部分，和上面的 dead_code 同理。
pub use wait::{
    WAIT, alive, assert_all_gone, assert_quiet_termination, wait_for_file, wait_for_path,
    wait_until, wait_until_within,
};

/// 613 天（毫秒）：发现问题时 Agent 时间与控制面时间的差（#167）。
pub const DAYS_613_MS: i64 = 613 * 24 * 3600 * 1000;

/// 测试进程读到的系统时间（Unix 毫秒）：没有拨动时 Agent 时间与它一致。
pub fn system_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// Agent 进程到目前为止的峰值常驻内存（`/proc/<pid>/status` 的 VmHWM）。
pub fn peak_rss_bytes(pid: u32) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let kib: u64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().strip_suffix("kB"))
        .and_then(|v| v.trim().parse().ok())
        .expect("VmHWM");
    kib * 1024
}

/// 数值经过 Agent 保持不变的测试（#450）共用的一组值。前几个数用默认配置的 serde_json 解析会差一个单位
/// （例如 7.038531e-26 读成 7.038530999999999e-26），后几个没有这个问题，一并放进来看没有被误伤。
/// 期望值由 f64 直接写出（最短表示），不经过任何解析，所以解析错了就对不上。
pub const NUMBERS: [f64; 12] = [
    29491.727857142858,
    7.038531e-26,
    123456789.12345679,
    60.157000000000004,
    1.0715660391465826e-75,
    -1.81996730402717e-179,
    -1.603964615428183e143,
    0.1,
    60.157,
    1e-7,
    5e-324,
    1.7976931348623157e308,
];
