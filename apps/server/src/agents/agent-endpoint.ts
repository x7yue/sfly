import type { AgentEndpointView } from "@sfly/schema";
import type { AgentInfo } from "../db/schema.js";

/**
 * 没有上报端口的 Agent：能力不能被其它 Agent 调用的原因。支持的版本每次 Hello 都上报（监听不了时带原因），
 * 没有的是最近一次连接时版本低于最低支持版本的那一行（#436），它升级之后重新连上才有。
 */
export const NO_ENDPOINT_REPORTED =
	"最近一次连接的 Agent 版本低于最低支持版本，没有上报供其它 Agent 连接的端口；升级后重新连接才有";

/**
 * 其它 Agent 连接这台 Agent 用的地址（ADR 0019）：对外地址取安装时显式配置的，没有配置时取控制面看到的连接来源地址。
 * Agent 页显示它；派发任务时据此把被引用的 Agent 的地址和端口随任务下发。
 */
export function agentEndpoint(info: Pick<AgentInfo, "peer" | "source_address">): AgentEndpointView {
	const configured = info.peer?.public_address;
	return {
		address: configured || (info.source_address ?? ""),
		address_source: configured ? "configured" : "connection",
		port: info.peer?.port ?? null,
		unavailable_reason: info.peer ? info.peer.listen_error || null : NO_ENDPOINT_REPORTED,
	};
}

/**
 * 连接来源地址（Node 的 `socket.remoteAddress`）：IPv4 连到双栈监听时是 `::ffff:10.0.0.5` 这样的映射地址，
 * 还原成 IPv4 写法。
 */
export function sourceAddress(remoteAddress: string | undefined): string {
	if (!remoteAddress) return "";
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(remoteAddress);
	return mapped?.[1] ?? remoteAddress;
}
