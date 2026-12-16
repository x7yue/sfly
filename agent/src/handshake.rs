//! 和控制面握手：发 Hello、等 Welcome（[`connect`]）。

use anyhow::{Context as _, bail};
use tokio::sync::mpsc;
use tokio_stream::StreamExt as _;
use tokio_stream::wrappers::ReceiverStream;
use tonic::Streaming;

use crate::logs::Outgoing;
use crate::oversize::Recent;
use crate::proto::agent_gateway_client::AgentGatewayClient;
use crate::proto::{
    AgentMessage, DevPackage, Hello, InstalledPackage, PeerEndpoint, RunningTask, ServerMessage,
    Welcome, agent_message, server_message,
};
use crate::{Config, Link};
use crate::{capabilities, clock, environment, secret};

/// Agent 收一条消息的大小上限，和控制面一侧的 `MAX_SERVER_MESSAGE_BYTES` 保持一致。
pub const MAX_SERVER_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// 已完成握手的连接。
pub struct Connection {
    pub welcome: Welcome,
    /// 发往控制面的消息（[`Outgoing`] 带着它占用的遥测排队字节：控制面声明 `telemetry_acks` 时，
    /// 确认之后才从排队上限里减；否则交给传输层就减）。
    pub outbound: mpsc::Sender<Outgoing>,
    /// 控制面推送的消息。
    pub inbound: Streaming<ServerMessage>,
}

/// Hello 里随 Agent 当前状态变化的内容（名称、令牌、版本等其余字段来自 [`Config`]）。
#[derive(Debug, Clone, Default)]
pub struct HelloContent {
    /// 共享 venv 中已安装的节点包。
    pub installed_packages: Vec<InstalledPackage>,
    /// 以开发模式加载的节点包。新的 Agent 不再填（#1215）：收到 Welcome 的 `report_dev_packages` 之后在连接上
    /// 单独发 `DevPackages`（见 [`serve`](crate::serve)）。字段留着是因为旧 Agent 仍在 Hello 里填它，控制面照常收。
    pub dev_packages: Vec<DevPackage>,
    /// 手上的任务：正在执行（含安装中）的，以及已经结束、结果还没收到 Ack 的。
    pub running_tasks: Vec<RunningTask>,
    /// 供其它 Agent 连接的端口（[`peer::serve`](crate::peer::serve) 的结果）；没有监听时为 None。
    pub peer: Option<PeerEndpoint>,
}

/// 连接控制面的端点：保活和建连超时按 [`Link`]。
///
/// 沿用生成代码的构造入口 `Endpoint::new`（不用 `from_shared`），连接方式只在 [`Link`] 里调整。
fn endpoint(
    server: &str,
    link: &Link,
) -> Result<tonic::transport::Endpoint, tonic::transport::Error> {
    Ok(tonic::transport::Endpoint::new(server.to_string())?
        .connect_timeout(link.connect_timeout)
        .http2_keep_alive_interval(link.keepalive_interval)
        .keep_alive_timeout(link.keepalive_timeout))
}

/// 连接控制面，发送 Hello（带上已安装的节点包、开发版本和手上的任务）并等待 Welcome。
/// `recent` 记下最近发出的消息（含这条 Hello）：被网关以「消息超过上限」断开时靠它说出是哪一条（#745）。
pub async fn connect(
    config: &Config,
    content: HelloContent,
    recent: &Recent,
) -> anyhow::Result<Connection> {
    config.register_known_addresses();
    let HelloContent {
        installed_packages,
        dev_packages,
        running_tasks,
        peer,
    } = content;
    let link = &config.link;
    let channel = async { endpoint(&config.server, link)?.connect().await }
        .await
        .with_context(|| {
            format!(
                "connect to control plane at {}",
                secret::without_userinfo(&config.server)
            )
        })?;
    let mut client =
        AgentGatewayClient::new(channel).max_decoding_message_size(link.max_message_bytes);

    let (outbound, rx) = mpsc::channel(64);
    let now = clock::Reading::now();
    let hello = Outgoing::plain(AgentMessage {
        body: Some(agent_message::Body::Hello(Hello {
            name: config.name.clone(),
            token: config
                .token
                .as_ref()
                .map(|token| token.expose().to_string())
                .unwrap_or_default(),
            agent_version: config.version.clone(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            slots: config.slots,
            installed_packages,
            dev_packages,
            running_tasks,
            agent_time_unix_ms: now.agent_time_ms,
            monotonic_ms: now.monotonic_ms,
            capabilities: capabilities::reported(),
            peer,
            // 认识 `ServerMessage.telemetry_ack`：控制面据此在 Welcome 里回这一位，Agent 收到后按确认释放遥测（#1166）。
            // 对端是旧控制面时 Welcome 不带这一位，退回「交给传输层就释放」。
            telemetry_acks: true,
        })),
    });
    recent.record(hello.sent());
    outbound.send(hello).await.context("queue hello")?;

    let mut inbound = client
        .session(ReceiverStream::new(rx).map(Outgoing::into_message))
        .await
        .context("open agent stream")?
        .into_inner();

    match inbound.message().await.context("wait for welcome")? {
        Some(ServerMessage {
            body: Some(server_message::Body::Welcome(welcome)),
        }) => {
            // Welcome 里控制面下发的镜像等地址可以带用户名和密码：在 Agent 写任何一个之前登记（#757）。
            environment::register_welcome_addresses(&welcome);
            Ok(Connection {
                welcome,
                outbound,
                inbound,
            })
        }
        Some(other) => bail!("expected Welcome, got {other:?}"),
        None => bail!("control plane closed the stream before Welcome"),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn the_production_endpoint_has_the_connect_timeout() {
        let endpoint = endpoint("http://127.0.0.1:50051", &Link::default()).unwrap();
        assert_eq!(
            endpoint.get_connect_timeout(),
            Some(Duration::from_secs(10))
        );
    }

    #[test]
    fn the_connect_timeout_comes_from_the_link() {
        let link = Link {
            connect_timeout: Duration::from_secs(3),
            ..Link::default()
        };
        let endpoint = endpoint("http://127.0.0.1:50051", &link).unwrap();
        assert_eq!(endpoint.get_connect_timeout(), Some(Duration::from_secs(3)));
    }
}
