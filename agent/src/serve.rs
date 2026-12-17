//! 一条连接上的收发（[`serve`]）：派发和取消任务、上报结果、心跳、安装状态、日志和指标。

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, watch};

use crate::handshake::Connection;
use crate::logs::Outgoing;
use crate::main_loop::Sweep;
use crate::oversize::Recent;
use crate::proto::{
    AgentMessage, DevPackage, DevPackages, Heartbeat, InstallStatus, TaskResult, agent_message,
    server_message,
};
use crate::runtime::Runtime;
use crate::{DEFAULT_HEARTBEAT_INTERVAL, clock, host, logs, proto, update};

fn result_message(result: TaskResult) -> AgentMessage {
    AgentMessage {
        body: Some(agent_message::Body::Result(result)),
    }
}

/// `AgentMessage.result` 的字段号（`proto/sfly/agent/v1/agent.proto`）：[`result_message_size`] 用；测试把它和真的编码对一遍。
const RESULT_FIELD: u32 = 6;

/// 这条结果作为一条 `AgentMessage`（[`result_message`]）发出时编码之后的大小：控制面的网关拿一条消息的上限比的是它
/// （长度前缀里的长度），不是结果自己的编码长度，差一个字段标签加长度前缀（4 到 5 个字节）。不复制结果，直接算。
pub(crate) fn result_message_size(result: &TaskResult) -> usize {
    use prost::Message as _;
    use prost::encoding::{encoded_len_varint, key_len};
    let len = result.encoded_len();
    key_len(RESULT_FIELD) + encoded_len_varint(len as u64) + len
}

/// 任务执行方发往控制面的消息。
pub(super) struct Channels<'a> {
    pub(super) installs: &'a mut mpsc::UnboundedReceiver<InstallStatus>,
    /// 日志、进度与指标；先于结果处理，任务的日志和指标总在它的结果之前发出。
    pub(super) telemetry: &'a mut logs::TelemetryReceiver,
    /// 主机快照（#287）：采集线程在自己的线程里，这里只取成品。
    pub(super) host: &'a mut host::Host,
}

/// 发往控制面，并记下最近几条（[`Recent`]）：被网关以「消息超过上限」断开时，靠它说出是哪一条（#745）。
async fn send(
    outbound: &mpsc::Sender<Outgoing>,
    recent: &Recent,
    message: Outgoing,
) -> anyhow::Result<()> {
    recent.record(message.sent());
    outbound.send(message).await?;
    Ok(())
}

/// 本次连接上的开发包清单上报（#1215）：只有 Welcome 里给过 `report_dev_packages` 的连接才发。
///
/// 收到 Welcome 之后发一次（空列表也发：它表示「确实没有加载任何开发包」，与「没上报过」不同），之后名单变了
/// （`sfly dev` 重跑、加载或卸载）才重报；不是每条心跳都发。旧控制面不带这个位，一条都不发——它不认识这个
/// oneof 分支，发了会当成未知消息。
struct DevReport {
    enabled: bool,
    /// 这条连接上最近一次发出去的清单；还没发过是 None。
    last: Option<Vec<DevPackage>>,
}

impl DevReport {
    fn new(enabled: bool) -> Self {
        Self {
            enabled,
            last: None,
        }
    }

    /// 名单和上次发出去的不一样就返回要发的一条；控制面没要求、或者没变时返回 None。
    fn changed(&mut self, current: Vec<DevPackage>) -> Option<DevPackages> {
        if !self.enabled || self.last.as_ref() == Some(&current) {
            return None;
        }
        self.last = Some(current.clone());
        Some(DevPackages { packages: current })
    }
}

/// 现在登记着的开发包（整份，按包名排序）。
fn dev_packages(runtime: &Runtime) -> Vec<DevPackage> {
    runtime.dev.list().iter().map(|e| e.to_proto()).collect()
}

/// 名单变了就发一条 DevPackages（整份替换控制面存着的清单）。
async fn report_dev_packages(
    report: &mut DevReport,
    runtime: &Runtime,
    outbound: &mpsc::Sender<Outgoing>,
    recent: &Recent,
) -> anyhow::Result<()> {
    if let Some(packages) = report.changed(dev_packages(runtime)) {
        send(
            outbound,
            recent,
            Outgoing::plain(AgentMessage {
                body: Some(agent_message::Body::DevPackages(packages)),
            }),
        )
        .await?;
    }
    Ok(())
}

/// 在一条连接上收发消息，直到连接结束。
pub(super) async fn serve(
    mut connection: Connection,
    runtime: &Arc<Runtime>,
    channels: Channels<'_>,
    updater: &Arc<update::Updater>,
    sweep: &mut Sweep,
    recent: &Recent,
) -> anyhow::Result<()> {
    let Channels {
        installs,
        telemetry,
        host,
    } = channels;
    let interval = match connection.welcome.heartbeat_interval_ms {
        0 => DEFAULT_HEARTBEAT_INTERVAL,
        ms => Duration::from_millis(ms.into()),
    };
    let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut status = updater.subscribe();
    let heartbeat_message = |running_tasks, status: &mut watch::Receiver<proto::AgentUpdate>| {
        let now = clock::Reading::now();
        AgentMessage {
            body: Some(agent_message::Body::Heartbeat(Heartbeat {
                running_tasks,
                update: Some(status.borrow_and_update().clone()),
                // 控制面据此更新时钟偏差（ADR 0018）。
                agent_time_unix_ms: now.agent_time_ms,
                monotonic_ms: now.monotonic_ms,
            })),
        }
    };
    let (resent, given_up) = runtime.ledger.resend();
    // 一直不被接受的结果不能无限重连重发（#1231）：到了重发上限的已经不在台账里，任务不再出现在心跳里，
    // 控制面按连续两次心跳都没有上报判 agent_lost；重试配置不是 0 的话会重新排队（默认不重试）。
    // 前缀固定，便于搜索。
    for given in given_up {
        eprintln!(
            "result send limit: task {} attempt {}: rejected {} times without an ack, not sent again; \
             the control plane will fail the task as agent_lost and retry it only if the node has retries",
            given.task_id, given.attempt, given.sends
        );
        telemetry.task_ended(&given.task_id, given.attempt);
    }
    for result in resent {
        send(
            &connection.outbound,
            recent,
            Outgoing::plain(result_message(result)),
        )
        .await?;
    }
    // 收到 Welcome 之后单独上报一次开发包清单（#1215）：Hello 里已经不再带它。紧挨着第一条心跳之前发，
    // 控制面按顺序处理这条连接上的消息，看到「已准备好」时清单通常也已经在库里了。
    let mut dev_report = DevReport::new(connection.welcome.report_dev_packages);
    report_dev_packages(&mut dev_report, runtime, &connection.outbound, recent).await?;
    // 准备好环境、开始接收任务：立即发一次心跳，不等第一个心跳周期。控制面把 Welcome 之后的第一次心跳当作
    // 已准备好，从这时起才派发（#219）；它同时为重连前手上的任务续约，需要更新时界面上也马上能看到更新状态。
    send(
        &connection.outbound,
        recent,
        Outgoing::plain(heartbeat_message(runtime.ledger.held(), &mut status)),
    )
    .await?;
    loop {
        // 排空：手上的任务都结束、结果都被 Ack 后替换并 execve（成功时不返回）。
        if updater.poll(runtime.ledger.held().len()) == update::Drain::Replace {
            send(
                &connection.outbound,
                recent,
                Outgoing::plain(heartbeat_message(Vec::new(), &mut status)),
            )
            .await?;
            updater.replace_and_exec().await;
        }
        tokio::select! {
            biased;
            message = connection.inbound.message() => {
                let Some(message) = message? else { return Ok(()) };
                match message.body {
                    // 排空中不接新任务：不执行、不续约，控制面按 agent_lost 处理。
                    Some(server_message::Body::Assign(task)) if updater.draining() => {
                        eprintln!(
                            "ignored task {} attempt {}: the agent is updating itself",
                            task.task_id, task.attempt
                        );
                    }
                    Some(server_message::Body::Assign(task)) => match runtime.ledger.accept(&task) {
                        Some(cancel) => {
                            let runtime = runtime.clone();
                            tokio::spawn(async move { runtime.run_task(task, cancel).await });
                        }
                        None => eprintln!(
                            "ignored task {} attempt {}: already held",
                            task.task_id, task.attempt
                        ),
                    },
                    Some(server_message::Body::Cancel(cancel)) => {
                        if !runtime
                            .ledger
                            .cancel(&cancel.task_id, cancel.attempt, cancel.force)
                        {
                            eprintln!(
                                "ignored cancel for task {} attempt {}: not running here",
                                cancel.task_id, cancel.attempt
                            );
                        }
                    }
                    // 立即更新：控制面已让这些任务以 agent_lost 失败。按取消流程终止它们（取消标记、SIGTERM、宽限期），
                    // 结果照常上报、被 Ack 后 poll 看到 0 就替换。
                    Some(server_message::Body::UpdateNow(_)) => {
                        updater.update_now();
                        let terminated = runtime.ledger.cancel_all(false);
                        eprintln!(
                            "control plane asked to update now: terminating {terminated} task(s)"
                        );
                    }
                    Some(server_message::Body::Ack(ack)) => {
                        if runtime.acked(&ack.task_id, ack.attempt) {
                            telemetry.task_ended(&ack.task_id, ack.attempt);
                        }
                    }
                    // 控制面最终处置了哪些遥测（#1166）：推进水位，确认过的从缓冲里释放。
                    Some(server_message::Body::TelemetryAck(ack)) => telemetry.acked(&ack),
                    // 控制面拒收了这条结果、而且再发也不会被接受（#1231）：从台账里拿掉，不再重发。任务照常按心跳里
                    // 少了它判 agent_lost、由控制面按重试配置重跑。前缀固定，便于搜索。
                    Some(server_message::Body::Nack(nack)) => match runtime
                        .ledger
                        .nack(&nack.task_id, nack.attempt)
                    {
                        Some(sends) => {
                            eprintln!(
                                "result rejected: task {} attempt {} after {sends} send(s): {}",
                                nack.task_id, nack.attempt, nack.reason
                            );
                            telemetry.task_ended(&nack.task_id, nack.attempt);
                        }
                        None => eprintln!(
                            "ignored rejection for task {} attempt {}: no such result",
                            nack.task_id, nack.attempt
                        ),
                    },
                    Some(server_message::Body::PeerKeys(keys)) => runtime.host.trust.replace_keys(&keys.keys),
                    other => eprintln!("ignored message from control plane: {other:?}"),
                }
            }
            Some(message) = telemetry.next() => {
                // 交给传输层之后才推进 `sent`：发送失败（连接断了）时留在这里，下一条连接从确认点之后重发（#1166）。
                send(&connection.outbound, recent, message).await?;
                telemetry.sent();
            }
            _ = heartbeat.tick() => {
                // 只为手上的任务续约；控制面据此发现 Agent 已经丢失的任务。
                send(
                    &connection.outbound,
                    recent,
                    Outgoing::plain(heartbeat_message(runtime.ledger.held(), &mut status)),
                )
                .await?;
                // 名单变了就顺手重报（#1215）：正常情况下下面的安装状态已经报过一次，这里是兜底，
                // 不是每条心跳都发（一样才不发）。
                report_dev_packages(&mut dev_report, runtime, &connection.outbound, recent).await?;
            }
            // 更新状态变化时立即上报。
            Ok(()) = status.changed() => {
                send(
                    &connection.outbound,
                    recent,
                    Outgoing::plain(heartbeat_message(runtime.ledger.held(), &mut status)),
                )
                .await?;
            }
            result = runtime.ledger.next_result() => {
                send(
                    &connection.outbound,
                    recent,
                    Outgoing::plain(result_message(result)),
                )
                .await?;
            }
            // 被放弃的任务结束：没有结果要发，手上却少了一个任务。回到循环顶部重新判断排空，
            // 不等下一次心跳（自更新在排空时等着手上的任务都结束）。
            () = runtime.ledger.discarded() => {}
            Some(status) = installs.recv() => {
                connection
                    .outbound
                    .send(Outgoing::plain(AgentMessage {
                        body: Some(agent_message::Body::Install(status)),
                    }))
                    .await?;
                // 加载、卸载开发包会产生安装状态：清单这时候变了就跟着重报（#1215），不等下一次心跳。
                report_dev_packages(&mut dev_report, runtime, &connection.outbound, recent).await?;
            }
            // 主机快照（#287）：采集线程按 Welcome 下发的间隔在自己的线程里采，这里只发。
            Some(snapshot) = host.next() => {
                send(
                    &connection.outbound,
                    recent,
                    Outgoing::plain(AgentMessage {
                        body: Some(agent_message::Body::HostSnapshot(snapshot)),
                    }),
                )
                .await?;
            }
            () = tokio::time::sleep_until(sweep.next) => {
                if sweep.due() {
                    runtime.sweep();
                }
            }
        }
    }
}

#[cfg(test)]
mod limit_tests {
    use super::*;

    /// 控制面比的是整条消息：这个数和真的编码一样，长度前缀的字节数变化的几个边界（127/128、16383/16384、2 MiB）两侧都对。
    #[test]
    fn the_size_of_a_result_message_is_the_size_of_the_whole_message() {
        use prost::Message as _;
        let sizes = [
            0, 1, 100, 120, 124, 125, 126, 127, 128, 129, 16_380, 16_383, 16_384, 16_385,
        ];
        let big = [
            2 * 1024 * 1024 - 1,
            2 * 1024 * 1024,
            2 * 1024 * 1024 + 1,
            40 * 1024 * 1024,
        ];
        for text in sizes.into_iter().chain(big) {
            let result = TaskResult {
                task_id: "t".into(),
                attempt: 1,
                outputs_json: "x".repeat(text),
                ..Default::default()
            };
            assert_eq!(
                result_message_size(&result),
                result_message(result.clone()).encoded_len(),
                "输出 {text} 字节"
            );
            assert!(result_message_size(&result) > result.encoded_len());
        }
    }
}

#[cfg(test)]
mod unknown_message_tests {
    use prost::Message as _;

    use crate::proto::{Nack, ServerMessage, server_message};

    /// 旧版 Agent 不认识控制面新增的消息（#1231 的 Nack）：prost 把没见过的 oneof 字段放进未知字段，`body` 是 None，
    /// [`serve`] 的兜底分支忽略它，连接照常。
    #[test]
    fn an_unknown_message_from_the_control_plane_decodes_to_no_body() {
        // ServerMessage.oneof server_message 里还没有的字段号（99），长度 0 的嵌入消息。
        let future = [0x9a, 0x06, 0x00];
        let message = ServerMessage::decode(&future[..]).unwrap();
        assert!(message.body.is_none());
    }

    /// Nack 是控制面→Agent 消息的字段 7、wire type 2（`proto/sfly/agent/v1/agent.proto`）：编码、解码都对得上。
    #[test]
    fn a_nack_is_field_seven_of_the_server_message() {
        let message = ServerMessage {
            body: Some(server_message::Body::Nack(Nack {
                task_id: "t".into(),
                attempt: 1,
                reason: "why".into(),
            })),
        };
        let bytes = message.encode_to_vec();
        assert_eq!(bytes[0], 0x3a);
        assert_eq!(ServerMessage::decode(&bytes[..]).unwrap(), message);
    }
}
