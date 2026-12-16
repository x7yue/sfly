//! 静默中断的 TCP 代理（#730、#1166）：开关翻开后，**当前**这条连接收下字节但不再转发（两个方向都是），
//! 之后的连接照常转发。用来造「连接静默中断」和「已经发出去、控制面没有回确认」这两种现场。

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};

/// 数服务端方向已经转发给客户端的响应头：要等流已经打开才让连接静默，否则落成另一种失败。
#[derive(Default)]
struct HeadWatcher {
    buffer: Vec<u8>,
}

impl HeadWatcher {
    /// 喂进一段服务端发来的字节；返回其中完整出现的响应头个数。
    fn push(&mut self, data: &[u8]) -> usize {
        self.buffer.extend_from_slice(data);
        let mut heads = 0;
        while self.buffer.len() >= 9 {
            let length = u32::from_be_bytes([0, self.buffer[0], self.buffer[1], self.buffer[2]]);
            let total = 9 + length as usize;
            if self.buffer.len() < total {
                break;
            }
            let kind = self.buffer[3];
            let stream = u32::from_be_bytes(self.buffer[5..9].try_into().unwrap()) & 0x7fff_ffff;
            if kind == 1 && stream != 0 {
                heads += 1;
            }
            self.buffer.drain(..total);
        }
        heads
    }
}

/// 一个转发到 `target` 的代理。连接序号从 1 开始。
pub struct Proxy {
    addr: SocketAddr,
    /// 已经接受过多少条连接。
    accepted: Arc<AtomicUsize>,
    /// 静默到第几条连接（含）：小于等于它的连接收下字节、丢掉，不再转发。
    silent_upto: Arc<AtomicUsize>,
    /// 第一条连接上，已经转发给客户端的响应头个数（握手测试用）。
    heads_forwarded: Arc<AtomicUsize>,
}

impl Proxy {
    pub async fn start(target: SocketAddr) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let silent_upto = Arc::new(AtomicUsize::new(0));
        let heads_forwarded = Arc::new(AtomicUsize::new(0));
        let (count, silence, heads) = (
            accepted.clone(),
            silent_upto.clone(),
            heads_forwarded.clone(),
        );
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let generation = count.fetch_add(1, Ordering::SeqCst) + 1;
                let (silence, heads) = (silence.clone(), heads.clone());
                tokio::spawn(async move {
                    let Ok(server) = TcpStream::connect(target).await else {
                        return;
                    };
                    let (client_read, client_write) = client.into_split();
                    let (server_read, server_write) = server.into_split();
                    let up = pipe(client_read, server_write, generation, silence.clone(), None);
                    // 只有第一条连接数响应头（握手测试关心的是第一条连接上「流有没有打开」）。
                    let down = pipe(
                        server_read,
                        client_write,
                        generation,
                        silence,
                        (generation == 1).then_some(heads),
                    );
                    let _ = tokio::join!(up, down);
                });
            }
        });
        Self {
            addr,
            accepted,
            silent_upto,
            heads_forwarded,
        }
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// 让当前这条连接静默：此后两个方向的字节都被收下、丢掉；之后建立的连接照常转发。
    /// 连接已经断掉时什么也不做（下一个连接是新的序号，不受影响）。
    pub fn go_silent(&self) {
        self.silent_upto
            .store(self.accepted.load(Ordering::SeqCst), Ordering::SeqCst);
    }

    /// 第一条连接上，已经转发给客户端的响应头个数。
    pub fn heads_forwarded(&self) -> usize {
        self.heads_forwarded.load(Ordering::SeqCst)
    }
}

/// 把 `from` 读到的字节写给 `to`；这条连接被静默之后只读不写。`heads` 非空时数转发出去的响应头。
async fn pipe(
    mut from: OwnedReadHalf,
    mut to: OwnedWriteHalf,
    generation: usize,
    silent_upto: Arc<AtomicUsize>,
    heads: Option<Arc<AtomicUsize>>,
) {
    let mut buffer = vec![0u8; 16 * 1024];
    let mut watcher = HeadWatcher::default();
    while let Ok(read) = from.read(&mut buffer).await {
        if read == 0 {
            break;
        }
        if generation <= silent_upto.load(Ordering::SeqCst) {
            continue;
        }
        if to.write_all(&buffer[..read]).await.is_err() {
            break;
        }
        if let Some(heads) = &heads {
            heads.fetch_add(watcher.push(&buffer[..read]), Ordering::SeqCst);
        }
    }
}
