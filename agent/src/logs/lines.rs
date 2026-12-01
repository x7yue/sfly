//! 标准输出、标准错误按行读取（[`read_pipe`]）：按换行拆开、过长的行拆成几段（[`LineSplitter`]），原始内容写一份副本（[`LogCopy`]）。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::clock;
use crate::proto::{LogLevel, LogSource};

use super::{MAX_LINE_BYTES, Pending, SPLIT_CONTEXT_BYTES, Tail};

/// 逐行读取一个管道，原始内容同时写到 `copy`（写失败时忽略），并在 `tail` 里保留最后一段；
/// 每次读取拆出的行作为一块交给 `lines`。通道有界：转发跟不上时不再读管道，写满后节点写标准输出 / 标准错误
/// 等待（背压），Agent 内存里不会越积越多，日志也不丢。转发器已经结束（执行器退出后等管道关闭超时）时
/// 照常读完管道、写副本，只是不再转发。
pub(super) async fn read_pipe(
    mut pipe: impl AsyncRead + Unpin,
    copy: PathBuf,
    source: LogSource,
    level: LogLevel,
    lines: mpsc::Sender<Vec<Pending>>,
    tail: Option<Arc<Tail>>,
) {
    let mut copy = LogCopy::create(copy).await;
    let mut splitter = LineSplitter::default();
    let mut buf = vec![0u8; 16 * 1024];
    let mut chunk = Vec::new();
    // 两个时钟每次读取各读一次，这次读取拆出的行共用（一次读取里的行本来就是同时到的）。
    let emit = |chunk: &mut Vec<Pending>, at: clock::Reading, line: Line| {
        chunk.push(Pending {
            before: line.before,
            after: line.after,
            time_unix_ms: at.agent_time_ms,
            monotonic_ms: at.monotonic_ms,
            source,
            level,
            text: line.text,
        });
    };
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let at = clock::Reading::now();
        if let Some(tail) = &tail {
            tail.push(&buf[..n]);
        }
        copy.write(&buf[..n]).await;
        splitter.push(&buf[..n], |line| emit(&mut chunk, at, line));
        if !chunk.is_empty() {
            let _ = lines.send(std::mem::take(&mut chunk)).await;
        }
    }
    let at = clock::Reading::now();
    splitter.finish(|line| emit(&mut chunk, at, line));
    if !chunk.is_empty() {
        let _ = lines.send(chunk).await;
    }
    copy.flush().await;
}

/// 一个流在工作目录里的副本（`stdout.log` / `stderr.log`）：单个文件写到 [`LOG_FILE_MAX_BYTES`]
/// 时改名为 `.1`（覆盖旧的 `.1`）再新建，每个流最多两个文件。写失败时忽略（控制面有完整日志）。
struct LogCopy {
    path: PathBuf,
    file: Option<tokio::fs::File>,
    written: u64,
}

/// `stdout.log` / `stderr.log` 单个文件的上限。
const LOG_FILE_MAX_BYTES: u64 = 8 * 1024 * 1024;

impl LogCopy {
    async fn create(path: PathBuf) -> LogCopy {
        let file = Self::open(&path).await;
        LogCopy {
            path,
            file,
            written: 0,
        }
    }

    async fn open(path: &Path) -> Option<tokio::fs::File> {
        match tokio::fs::File::create(path).await {
            Ok(file) => Some(file),
            Err(error) => {
                eprintln!("cannot create {}: {error}", path.display());
                None
            }
        }
    }

    async fn write(&mut self, bytes: &[u8]) {
        if self.written > 0 && self.written + bytes.len() as u64 > LOG_FILE_MAX_BYTES {
            self.flush().await;
            self.file = None;
            let mut rotated = self.path.clone().into_os_string();
            rotated.push(".1");
            let _ = tokio::fs::rename(&self.path, rotated).await;
            self.file = Self::open(&self.path).await;
            self.written = 0;
        }
        if let Some(file) = self.file.as_mut()
            && file.write_all(bytes).await.is_ok()
        {
            self.written += bytes.len() as u64;
        }
    }

    async fn flush(&mut self) {
        if let Some(file) = self.file.as_mut() {
            let _ = file.flush().await;
        }
    }
}

/// [`LineSplitter`] 切出的一行（或超长行的一段）。
pub struct Line {
    /// 这一行（这一段）的文字，不含换行符。原始字节不超过 [`MAX_LINE_BYTES`]；不是合法的 UTF-8 时有损转换（每个坏字节换成
    /// 3 字节的替换字符），转换之后的字节数可以到 [`MAX_LINE_BYTES`] 的 3 倍，上下文（[`Line::before`]、[`Line::after`]）也一样。
    pub text: String,
    /// 超长行被拆开时：同一行里前一段结尾的最多 [`SPLIT_CONTEXT_BYTES`] 字节（第一段和没有拆开的行是空串）。
    pub before: String,
    /// 超长行被拆开时：同一行里后一段开头的最多 [`SPLIT_CONTEXT_BYTES`] 字节（最后一段和没有拆开的行是空串）。
    pub after: String,
}

/// 按换行拆分字节流；去掉行尾的 `\r`，过长（超过 [`MAX_LINE_BYTES`] 字节）的行拆开。公开只是为了基准测试（benches/telemetry.rs）。
///
/// 拆开的位置落在字符（UTF-8）边界上，每一段多带两小段只用来打码的上下文（[`Line::before`]、[`Line::after`]），所以一个 secret 值
/// 正好跨在拆分处时（每种写法的长度不超过 [`SPLIT_CONTEXT_BYTES`]），控制面看任何一段都认得出它。为了带上后一段的开头，一段要等到这一行又读到 [`SPLIT_CONTEXT_BYTES`]
/// 字节（或这一行结束）才交出去；拆在哪里只取决于这一行的内容，和每次读到多少字节无关。
#[derive(Default)]
pub struct LineSplitter {
    /// 当前这一行还没有交出去的字节（包括向后看的那一段）。
    partial: Vec<u8>,
    /// 当前这一行前一段结尾的最多 [`SPLIT_CONTEXT_BYTES`] 字节（落在字符边界上）；这一行还没有拆开时为空。
    before: Vec<u8>,
}

/// `bytes[pos]` 是不是 UTF-8 的后续字节（不是一个字符的开头）。
fn is_continuation(byte: u8) -> bool {
    byte & 0xC0 == 0x80
}

/// 不大于 `pos` 的最近的字符边界（`pos` 超出 `bytes` 时是末尾）；最多往回退 3 字节（一个字符最多 4 字节），
/// 连续的后续字节不是合法的 UTF-8 时不再退（有损转换时每个坏字节各自换成替换字符），免得退到头。
fn boundary_at_or_before(bytes: &[u8], pos: usize) -> usize {
    if pos >= bytes.len() {
        return bytes.len();
    }
    let mut pos = pos;
    for _ in 0..3 {
        if pos > 0 && is_continuation(bytes[pos]) {
            pos -= 1;
        }
    }
    pos
}

/// 不小于 `pos` 的最近的字符边界；最多往前进 3 字节。
fn boundary_at_or_after(bytes: &[u8], pos: usize) -> usize {
    let mut pos = pos;
    for _ in 0..3 {
        if pos < bytes.len() && is_continuation(bytes[pos]) {
            pos += 1;
        }
    }
    pos
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

impl LineSplitter {
    /// 追加一段字节，每切出一个完整的行（或过长被拆开的一段）调用一次 `emit`。
    pub fn push(&mut self, mut bytes: &[u8], mut emit: impl FnMut(Line)) {
        while !bytes.is_empty() {
            match bytes.iter().position(|&b| b == b'\n') {
                Some(i) => {
                    self.partial.extend_from_slice(&bytes[..i]);
                    bytes = &bytes[i + 1..];
                    self.end_line(&mut emit);
                }
                None => {
                    self.partial.extend_from_slice(bytes);
                    bytes = &[];
                    // 这一行已经比一段加上后面的上下文还长：前面的一段可以交出去了。要**比**它长，不能等于：正好等于时，
                    // 向后看的那一段的终点是读到的末尾，下一个字节还没有到（可能是半个字符的后续字节，或者行尾的 `\r`），
                    // 这时落在字符边界上的判断和整行一次给时不一样，拆在哪里就和每次读到多少字节有关了。
                    while self.partial.len() > MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES {
                        self.emit_piece(&mut emit);
                    }
                }
            }
        }
    }

    /// 交出当前这一行的第一段（`partial` 比一段长）：文字不超过 [`MAX_LINE_BYTES`] 字节、落在字符边界上，
    /// 带上前一段的结尾和后面的开头。
    fn emit_piece(&mut self, emit: &mut impl FnMut(Line)) {
        let cut = boundary_at_or_before(&self.partial, MAX_LINE_BYTES);
        let after_end = boundary_at_or_before(&self.partial, cut + SPLIT_CONTEXT_BYTES);
        emit(Line {
            text: lossy(&self.partial[..cut]),
            before: lossy(&self.before),
            after: lossy(&self.partial[cut..after_end]),
        });
        let tail_start = boundary_at_or_after(
            &self.partial[..cut],
            cut.saturating_sub(SPLIT_CONTEXT_BYTES),
        );
        self.before = self.partial[tail_start..cut].to_vec();
        self.partial.drain(..cut);
    }

    /// 一行结束（读到换行，或流结束）：去掉行尾的 `\r`，把剩下的交出去；还比一段长就先一段一段拆。
    fn end_line(&mut self, emit: &mut impl FnMut(Line)) {
        if self.partial.last() == Some(&b'\r') {
            self.partial.pop();
        }
        self.emit_rest(emit);
    }

    /// 把 `partial` 里剩下的交出去；还比一段长就先一段一段拆。
    fn emit_rest(&mut self, emit: &mut impl FnMut(Line)) {
        while self.partial.len() > MAX_LINE_BYTES {
            self.emit_piece(emit);
        }
        emit(Line {
            text: lossy(&self.partial),
            before: lossy(&self.before),
            after: String::new(),
        });
        self.partial.clear();
        self.before.clear();
    }

    /// 把一段文字当作完整的一行：不按换行再拆、不去掉行尾的 `\r`（事件里的文字，SDK 日志的一条消息可以有多行），
    /// 超过 [`MAX_LINE_BYTES`] 就和标准输出的超长行一样拆开、每段带上下文，每段至多 [`MAX_LINE_BYTES`] 字节，
    /// 拆在字符边界上，拆在哪里只取决于这段文字。
    pub fn split_whole(text: String, mut emit: impl FnMut(Line)) {
        let mut splitter = LineSplitter {
            partial: text.into_bytes(),
            before: Vec::new(),
        };
        splitter.emit_rest(&mut emit);
    }

    /// 流结束：剩下没有换行结尾的内容作为最后一行。
    pub fn finish(mut self, mut emit: impl FnMut(Line)) {
        if !self.partial.is_empty() {
            self.end_line(&mut emit);
        }
    }
}
