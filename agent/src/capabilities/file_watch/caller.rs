//! 调用的一方：节点所在的 Agent 把回复转给 SDK，连接中断时重连。

use std::future::Future;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_stream::StreamExt as _;
use tonic::Status;

use super::{FileWatch, MIN_HEARTBEAT, WatchStream};
use crate::calls::{
    Backoff, BoxFuture, Call, CallError, Target, format_seconds, no_reply, on_target,
};
use crate::capabilities::fs::file_json;
use crate::proto::agent_file_watch_client::AgentFileWatchClient;
use crate::proto::agent_file_watch_server::AgentFileWatch;
use crate::proto::{FileEventKind, WatchFilesRequest, watch_files_response};

// ---- 节点调用（[`crate::calls`]）----

/// 没有 `timeout` 时，对方超过这么久没有任何回复就认为连接已经中断。
const DEFAULT_SILENCE: Duration = Duration::from_secs(30);

/// 没有别的回复时，每隔这么久回复 SDK 一次保活（SDK 等每一帧最多 `timeout` 加 5 秒）。
const ALIVE: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
struct WatchArgs {
    directory: String,
    #[serde(default)]
    pattern: String,
    #[serde(default)]
    recursive: bool,
}

pub(super) fn watch_call(call: Call<'_>) -> BoxFuture<'_, Result<Value, CallError>> {
    Box::pin(watch(call))
}

/// 回复 SDK：转发快照和事件，没有别的回复时发保活。
struct Out<'c, 'a> {
    call: &'c mut Call<'a>,
    next_alive: Instant,
}

impl Out<'_, '_> {
    async fn item(&mut self, item: Value) -> Result<(), CallError> {
        self.call.item(item).await?;
        self.next_alive = Instant::now() + ALIVE;
        Ok(())
    }

    /// 等 `future` 的同时按时发保活。
    async fn alive_while<T>(&mut self, future: impl Future<Output = T>) -> Result<T, CallError> {
        tokio::pin!(future);
        loop {
            tokio::select! {
                biased;
                out = &mut future => return Ok(out),
                () = tokio::time::sleep_until(self.next_alive) => {
                    self.item(json!({ "alive": true })).await?;
                }
            }
        }
    }
}

/// 一次连接为什么结束。
enum Lost {
    /// 可以重连（连接中断、对方没有回应）：原因给人看。
    Retry(String),
    /// 不能重连，调用以这个错误结束。
    Fail(CallError),
}

/// `files.watch`：转发快照和事件，直到调用方放弃（或出错）；结果永远不会正常给出。
async fn watch(mut call: Call<'_>) -> Result<Value, CallError> {
    let WatchArgs {
        directory,
        pattern,
        recursive,
    } = call.args()?;
    let limit = call.timeout;
    let silence = limit.unwrap_or(DEFAULT_SILENCE);
    let heartbeat = (silence / 3).max(MIN_HEARTBEAT);
    let request = WatchFilesRequest {
        directory,
        pattern,
        recursive,
        heartbeat_ms: u32::try_from(heartbeat.as_millis()).unwrap_or(u32::MAX),
    };
    let target = call.target;
    let method = call.method;
    let service = FileWatch::new(call.host);
    let mut out = Out {
        next_alive: Instant::now() + ALIVE,
        call: &mut call,
    };
    // 连上过：之后连接中断时重连（第一次就连不上时和其它方法一样直接失败）。
    let mut connected = false;
    // 已经给过调用方一份完整的快照：重连后的快照标明可能有遗漏。
    let mut delivered = false;
    // 连接从什么时候中断、为什么。
    let mut lost: Option<(Instant, String)> = None;
    let mut backoff = Backoff::new();
    loop {
        let remaining = match (&lost, limit) {
            (Some((since, _)), Some(limit)) => Some(limit.saturating_sub(since.elapsed())),
            (_, limit) => limit,
        };
        let opening = open(target, &service, &request, remaining);
        let ended = match out.alive_while(opening).await? {
            Some(Ok(stream)) => {
                connected = true;
                let missed = delivered && lost.is_some();
                forward(&mut out, stream, silence, missed, &mut delivered, &mut lost).await?
            }
            // 第一次就没有打开监听：和其它方法一样以超时、连不通、目录不存在等失败。
            None if !connected => {
                return Err(no_reply(target, method, remaining.unwrap_or_default()));
            }
            Some(Err(status)) if !connected => return Err(target.error(status)),
            None => Lost::Retry(format!(
                "超过 {} 秒没有回应",
                format_seconds(remaining.unwrap_or_default())
            )),
            Some(Err(status)) if target.interrupted(&status) => {
                Lost::Retry(status.message().to_string())
            }
            Some(Err(status)) => Lost::Fail(target.error(status)),
        };
        let reason = match ended {
            Lost::Fail(error) => return Err(error),
            Lost::Retry(reason) => reason,
        };
        let Target::Remote(_) = target else {
            return Err(target.error(Status::internal(reason)));
        };
        let since = match &lost {
            Some((since, _)) => *since,
            None => {
                backoff.reset();
                Instant::now()
            }
        };
        if let Some(limit) = limit
            && since.elapsed() >= limit
        {
            return Err(target.error(Status::unavailable(format!(
                "监听的连接中断，{} 秒内没有重新连上：{reason}",
                format_seconds(limit)
            ))));
        }
        lost = Some((since, reason));
        out.alive_while(tokio::time::sleep(backoff.wait())).await?;
    }
}

/// 打开一次监听，最多等 `limit`：等不到回应时为 None。
async fn open(
    target: &Target,
    service: &FileWatch,
    request: &WatchFilesRequest,
    limit: Option<Duration>,
) -> Option<Result<WatchStream, Status>> {
    let opening =
        async { on_target!(stream target, service, AgentFileWatchClient::watch(request.clone())) };
    match limit {
        None => Some(opening.await),
        Some(limit) => tokio::time::timeout(limit, opening).await.ok(),
    }
}

/// 转发一次连接上的回复，直到连接结束。
async fn forward(
    out: &mut Out<'_, '_>,
    mut stream: WatchStream,
    silence: Duration,
    missed: bool,
    delivered: &mut bool,
    lost: &mut Option<(Instant, String)>,
) -> Result<Lost, CallError> {
    let target = out.call.target;
    // 这次连接上的快照是不是重连后的（之前给过调用方完整的快照）：要标明可能有遗漏。
    let mut missed = missed;
    loop {
        let deadline = Instant::now() + silence;
        let next = out
            .alive_while(tokio::time::timeout_at(deadline, stream.next()))
            .await?;
        let message = match next {
            Err(_) => {
                return Ok(Lost::Retry(format!(
                    "超过 {} 秒没有收到任何回复",
                    format_seconds(silence)
                )));
            }
            Ok(None) => return Ok(Lost::Retry("对方结束了监听".into())),
            Ok(Some(Err(status))) if target.interrupted(&status) => {
                return Ok(Lost::Retry(status.message().to_string()));
            }
            Ok(Some(Err(status))) => return Ok(Lost::Fail(target.error(status))),
            Ok(Some(Ok(response))) => response.message,
        };
        match message {
            Some(watch_files_response::Message::Snapshot(batch)) => {
                let files: Vec<Value> = batch.files.iter().map(file_json).collect();
                out.item(json!({
                    "snapshot": {
                        "files": files,
                        "first": batch.first,
                        "last": batch.last,
                        "missed": batch.missed || missed,
                    }
                }))
                .await?;
                if batch.last {
                    *delivered = true;
                    *lost = None;
                    missed = false;
                }
            }
            Some(watch_files_response::Message::Event(event)) => {
                let Some(file) = event.file else { continue };
                let kind = match FileEventKind::try_from(event.kind) {
                    Ok(FileEventKind::Created) => "created",
                    Ok(FileEventKind::Moved) => "moved",
                    Ok(FileEventKind::Closed) => "closed",
                    Ok(FileEventKind::Modified) => "modified",
                    Ok(FileEventKind::Deleted) => "deleted",
                    // 更新版本的 Agent 加的事件：这个版本不认识，跳过。
                    _ => continue,
                };
                let old_path = (!event.old_path.is_empty()).then_some(event.old_path);
                out.item(json!({
                    "event": { "kind": kind, "file": file_json(&file), "old_path": old_path }
                }))
                .await?;
            }
            Some(watch_files_response::Message::Heartbeat(_)) | None => {}
        }
    }
}
