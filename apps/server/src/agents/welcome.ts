import { create, toBinary } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
	type ServerMessage,
	ServerMessageSchema,
	TaskAction,
	type TaskDisposition,
	TaskDispositionSchema,
	WelcomeSchema,
} from "@sfly/proto";
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import type { RunningTaskRef } from "../gateway/agent-gateway.js";
import type { AgentEnvironmentFor } from "./agent-environment.js";
import type { PeerWelcomeFor } from "./peer-welcome.js";

/** 握手被控制面拒绝：网关把它变成带这个状态码的连接错误。 */
export class AgentSessionRejected extends Error {
	readonly code = Code.FailedPrecondition;

	constructor(message: string) {
		super(message);
		this.name = "AgentSessionRejected";
	}
}

/** Hello 里每个上报的任务回一项处置：控制面仍在等这次尝试的继续，否则放弃。 */
export function dispositionsFor(
	held: readonly RunningTaskRef[],
	kept: (task: RunningTaskRef) => boolean,
): TaskDisposition[] {
	return held.map((t) =>
		create(TaskDispositionSchema, {
			taskId: t.taskId,
			attempt: t.attempt,
			action: kept(t) ? TaskAction.CONTINUE : TaskAction.ABANDON,
		}),
	);
}

type Environment = Awaited<ReturnType<AgentEnvironmentFor>>;
type Peer = ReturnType<PeerWelcomeFor>;

/** 拼 Welcome：处置、心跳间隔、主机快照间隔、环境（地址类字段）、项目和公钥。每条 Welcome 都请 Agent 上报开发包清单（#1215）。 */
export function buildWelcome(parts: {
	dispositions: TaskDisposition[];
	heartbeatIntervalMs: number;
	/** Agent 发主机快照的间隔（#287）；0 表示用 Agent 自己的默认值。 */
	hostSnapshotIntervalMs: number;
	/** 这条连接声明了认识 telemetry_ack（#1166）：回填 Welcome.telemetry_acks，Agent 认这个位才知道可以等 ack。 */
	telemetryAcks: boolean;
	environment: Environment;
	peer: Peer;
}): ServerMessage {
	return create(ServerMessageSchema, {
		body: {
			case: "welcome",
			value: {
				dispositions: parts.dispositions,
				heartbeatIntervalMs: parts.heartbeatIntervalMs,
				hostSnapshotIntervalMs: parts.hostSnapshotIntervalMs,
				reportDevPackages: true,
				telemetryAcks: parts.telemetryAcks,
				...parts.environment,
				...parts.peer,
			},
		},
	});
}

const wireBytes = (message: ServerMessage) => toBinary(ServerMessageSchema, message).byteLength;

/** 哪些字段占了多少字节（只写字段名和字节数）。 */
function sizeBreakdown(welcome: ServerMessage): string {
	if (welcome.body.case !== "welcome") return "";
	const value = welcome.body.value;
	const part = (init: Parameters<typeof create<typeof WelcomeSchema>>[1]) =>
		toBinary(WelcomeSchema, create(WelcomeSchema, init)).byteLength;
	const sizes: [string, number][] = [
		["dispositions", part({ dispositions: value.dispositions })],
		["peer_keys", part({ peerKeys: value.peerKeys })],
		[
			"地址类字段",
			part({
				sdkWheelUrl: value.sdkWheelUrl,
				pypiMirror: value.pypiMirror,
				githubReleaseMirror: value.githubReleaseMirror,
				agentBinaryUrl: value.agentBinaryUrl,
				packageIndexUrl: value.packageIndexUrl,
				targetAgentVersion: value.targetAgentVersion,
			}),
		],
	];
	return sizes.map(([name, bytes]) => `${name} ${bytes}`).join("、");
}

/**
 * 保证 Welcome 放得进一条消息：超过上限时先去掉全部「继续」的处置（协议约定没有列出的任务按继续处理，语义相同），
 * 放得下就发，所有「放弃」的处置都在；仍然放不下抛 {@link AgentSessionRejected}。
 */
export function fitWelcome(
	welcome: ServerMessage,
	limit: number = MAX_SERVER_MESSAGE_BYTES,
): ServerMessage {
	if (wireBytes(welcome) <= limit) return welcome;
	if (welcome.body.case === "welcome") {
		const trimmed = create(ServerMessageSchema, {
			body: {
				case: "welcome",
				value: {
					...welcome.body.value,
					dispositions: welcome.body.value.dispositions.filter(
						(d) => d.action !== TaskAction.CONTINUE,
					),
				},
			},
		});
		if (wireBytes(trimmed) <= limit) return trimmed;
		throw new AgentSessionRejected(
			`Welcome ${wireBytes(trimmed)} 字节，超过上限 ${limit}：${sizeBreakdown(trimmed)}`,
		);
	}
	throw new AgentSessionRejected(`Welcome ${wireBytes(welcome)} 字节，超过上限 ${limit}`);
}
