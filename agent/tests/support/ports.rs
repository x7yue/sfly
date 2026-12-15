//! 本机端口的保留与挑选：这个测试进程里假控制面用过的端口不再分配给别的假控制面（#718、#832）。

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

/// 这个测试进程里假控制面用过的端口（关掉的也算）。
pub(super) fn used_ports() -> std::sync::MutexGuard<'static, HashSet<u16>> {
    static USED: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();
    USED.get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 这个端口是不是这个测试进程里某个假控制面用过的（关掉的也算）。
pub fn port_was_used_by_a_fake_control_plane(port: u16) -> bool {
    used_ports().contains(&port)
}

/// 占住一个本机端口：绑定在 127.0.0.1、不监听，留着返回的 socket 就一直占着（#832）。连它的得到「连接被拒绝」；
/// 没设 `SO_REUSEADDR`，别的 socket 都绑不了它，系统分端口（`listen(0)`、发起连接）时也跳过它。要一个「连不上的端口」时
/// 留着它；要模拟控制面过一会儿才上线时交给 [`super::FakeControlPlane::start_reserved`]，在同一个 socket 上监听，中间不空出来。
/// 先绑定再放掉、过后才用的端口，中间可能被别的测试或 Agent 拿去监听。
pub fn reserve_port() -> tokio::net::TcpSocket {
    let socket = tokio::net::TcpSocket::new_v4().expect("create a socket");
    socket
        .bind(([127, 0, 0, 1], 0).into())
        .expect("bind a port to reserve");
    used_ports().insert(socket.local_addr().unwrap().port());
    socket
}

/// 挑一个随机端口，跳过 `used` 里已有的：`bind` 每次绑定一个新的随机端口，返回端口和监听器；撞上用过的就放掉重绑，
/// 挑到的记进 `used`。
///
/// 为什么不让系统随便给：假控制面关掉之后，测试常常等一会儿在同一个端口上再起一个（模拟控制面下线又恢复），
/// Agent 在这期间每隔一阵重连。同一个测试进程里的测试并行跑，别的测试起假控制面时系统可能把这个刚空出来的端口
/// 给了它（CI 里出现过：#718），Agent 就连上了别人的假控制面——握手成功、被当成那边的会话，下线期间的指标和日志发给了
/// 不相干的测试；那边的 Agent 也被挤掉会话，两边轮流重连。用过的端口在整个进程里不再发给别的假控制面，
/// 只有显式 [`super::FakeControlPlane::start_on`] 才会重新绑它。
pub fn pick_unused_port<T>(
    used: &mut HashSet<u16>,
    mut bind: impl FnMut() -> std::io::Result<(u16, T)>,
) -> std::io::Result<(u16, T)> {
    // 用过的端口总共也就几十个，一千次里挑不出没用过的，说明 bind 给的不是随机端口。
    for _ in 0..1000 {
        let (port, listener) = bind()?;
        if used.insert(port) {
            return Ok((port, listener));
        }
    }
    Err(std::io::Error::other(
        "1000 次都撞上这个进程里用过的端口：bind 给的不像是随机端口",
    ))
}
