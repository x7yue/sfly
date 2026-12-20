import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { create } from "@bufbuild/protobuf";
import {
	Code,
	ConnectError,
	createConnectRouter,
	createContextKey,
	createContextValues,
	type HandlerContext,
	type ServiceImpl,
} from "@connectrpc/connect";
import {
	universalRequestFromNodeRequest,
	universalResponseToNodeResponse,
} from "@connectrpc/connect-node";
import {
	AgentGateway,
	type AgentMessage,
	type Hello,
	type ServerMessage,
	ServerMessageSchema,
} from "@sfly/proto";
import {
	AGENT_NAME_MAX_LENGTH,
	describeNameProblem,
	dotSegmentMessage,
	isDotSegment,
	nameProblem,
} from "@sfly/schema";
import {
	type AgentAuthenticator,
	type AuthOutcome,
	unknownTokenMessage,
} from "../agents/agent-auth.js";
import { agentClockReading } from "../agents/agent-clock.js";
import { sourceAddress } from "../agents/agent-endpoint.js";
import {
	type AgentConnection,
	AgentConnectionRefused,
	type AgentHub,
	DEFAULT_SLOTS,
	devPackageInfo,
	HandshakeNoLongerValid,
} from "../agents/agent-hub.js";
import { belowMinimumAgentVersion, belowMinimumMessage } from "../agents/min-agent-version.js";
import { AgentSessionRejected } from "../agents/welcome.js";
import { isAuthBusy } from "../db/auth-transaction.js";
import { HANDSHAKE_BUSY_MESSAGE, isBusy } from "../db/engine-waits.js";
import { AsyncQueue } from "../util/async-queue.js";
import { listening } from "../util/listen-error.js";
import { AuthSlots, DEFAULT_AUTH_SLOTS } from "./auth-slots.js";
import { HELLO_TOO_LARGE_MESSAGE } from "./busy-message.js";
import { ConnectionBudget, GATEWAY_BINARY_OPTIONS } from "./connection-budget.js";
import type { SettleReason } from "./envelope-guard.js";
import {
	HELLO_NAME_BYTES,
	HELLO_TOKEN_BYTES,
	limitRunningTasks,
	withinBytes,
} from "./field-quota.js";
import { createFrameDecoder, type FrameDecoder } from "./frame-decode.js";
import { helloSizeRefusal } from "./framed-hello-reader.js";
import {
	type HandshakeRefusal,
	HandshakeRequest,
	type HandshakeTimers,
} from "./handshake-request.js";
import { InputRegistry } from "./input-registry.js";
import {
	AGENT_MAX_PREHANDSHAKE,
	AGENT_MAX_PREHANDSHAKE_PER_SOURCE,
	prehandshakeLimitProblem,
} from "./prehandshake-limits.js";
import { type ProbeTiming, realKeepaliveClock, startProbeTiming } from "./probe-timing.js";
import { safeErrorCode } from "./safe-error-code.js";
import {
	KEEPALIVE_INTERVAL_MS,
	KEEPALIVE_TIMEOUT_MS,
	type KeepaliveOptions,
	PROBE_HARD_CAP_MS,
	startSessionKeepalive,
} from "./session-keepalive.js";
import { type ClampNote, storable } from "./storable.js";

const LIMITED_LISTS = {
	"Hello.running_tasks": "running_tasks",
	"Heartbeat.running_tasks": "running_tasks",
	"ActionBatch.events": "action_events",
	"ActionStart.fields": "action_fields",
	"ActionEnd.fields": "action_fields",
	"ActionMark.fields": "action_fields",
	"MetricPoint.labels": "metric_labels",
	"HostSnapshot.disks": "host_disks",
	"HostSnapshot.tasks": "host_tasks",
	"HostSnapshot.problems": "host_problems",
} as const satisfies Record<string, string>;

type LimitedList = (typeof LIMITED_LISTS)[keyof typeof LIMITED_LISTS];

function limitedList(notes: readonly ClampNote[]): LimitedList | undefined {
	for (const { field } of notes) {
		if (Object.hasOwn(LIMITED_LISTS, field))
			return LIMITED_LISTS[field as keyof typeof LIMITED_LISTS];
	}
	return undefined;
}

export interface AgentGatewayServer {
	/** 形如 http://127.0.0.1:50051，供 Agent 连接（h2c）。 */
	readonly url: string;
	close(): Promise<void>;
}

/** 网关把握手之后的事件交给它处理（引擎）。 */
export interface AgentSessionHandler {
	/**
	 * 握手完成：处置 Agent 手上的任务（Hello.running_tasks）并推送 Welcome（`conn.welcome()`）。
	 * 派发等 Agent 准备好环境：Welcome 之后的第一次心跳（`conn.heartbeat()`）。
	 */
	onOnline(conn: AgentConnection, runningTasks: RunningTaskRef[]): Promise<void>;
	/**
	 * 握手之后 Agent 发来的消息（字符串里的 NUL 已换成 U+FFFD，见 ./storable.ts）。
	 * 抛出的错误只影响这一条：网关记下来（`onError`），接着处理后面的消息，不关闭这条流。
	 * 任务结果例外：抛出表示结果没有落定（没回 Ack），网关关闭这条流，Agent 重连后重发。
	 */
	onMessage(conn: AgentConnection, message: AgentMessage): Promise<void>;
}

/** Agent 在 Hello 中上报的、手上的任务。 */
export interface RunningTaskRef {
	taskId: string;
	attempt: number;
	/** 执行器子进程已经启动（TaskStarted 可能随断开的连接丢失）。 */
	started: boolean;
}

/**
 * Agent 发来的单条消息的大小上限（连接库的 `readMaxBytes`）：80 MiB。
 *
 * 这是防止内存被一条消息占满的兜底，不是正常路径上的限制。要高过还没升级的 Agent 能发出的最大的一条：一批日志（`LogBatch`）条数
 * 上限 1000、每行最多 64 KiB，但 Agent 自己的排队上限是 64 MiB，超过的整批在 Agent 那边就丢掉了（#663），所以它真正发得出的最大
 * 一条是 64 MiB 多一点；80 MiB 比它高一截，升级途中的 Agent 不会被拒。
 *
 * **降它之前要看每一种消息的大小有没有上界**（Agent 一侧的上界列在 docs/ARCHITECTURE.md §6.1「Agent 发出的结果有上界」的表里）。
 * 超限的遥测（日志、指标、动作明细）只让这台 Agent 断一次：遥测断线时不重发。会重发的是没确认的结果，它的大小有上界
 * （#723）：节点输出不超过 1 MB，失败文字由 SDK 的执行器限长、Agent 再兜底（1 MiB 加一百多字节），一个结果约 1 MiB 多一点，
 * 远在这个上限以内；部署者把上限设得比一个结果还小时，Agent 认出控制面状态说明里的上限，把超过它的结果换成写明原因的失败再发，
 * 不会一直被拒。进度的说明文字有了上界（#744：显示 512 个字符，SDK 比它多 4096 个字符处截断，
 * 旧的 SDK 没有，由事件管道一行的 4 MiB 兜底）。**哪些消息大小还没有上界、降到多少要核对什么**见 docs/ARCHITECTURE.md 的上界表下面：
 * 事件管道一行有上界不等于聚合消息有上界（例如指标批按点数合并、不是按字节），降之前先核对。动作摘要有了上界（新的 SDK 一份不超过 1 MiB，#726；
 * 更大的在 Agent 一侧超过事件管道一行的 4 MiB 就整行丢弃，到不了这里）。
 * 还没升级到有 #723 的 Agent（Agent 跟着控制面升级）发出的巨大失败结果被拒之后会反复重连：重启 Agent 能让它停下来（台账只在内存里，
 * 控制面按 agent_lost 结束这次尝试、再按 retries 重试），重试又抛出同样的异常才会再来一遍。
 */
export const AGENT_MESSAGE_MAX_BYTES = 80 * 1024 * 1024;

/**
 * 一条连接上同时能处理的请求数：刚连上、还没完成握手时一个，完成握手之后放开到这个数。真实 Agent 和测试里的假 Agent 每条连接只开一个
 * Session 请求；重连是新连接，旧连接上的请求不占新连接的名额。
 */
export const AGENT_MAX_CONCURRENT_STREAMS = 4;

/** 刚连上时同时能处理的请求数；完成握手之后放开到 {@link AGENT_MAX_CONCURRENT_STREAMS}。 */
const AGENT_INITIAL_CONCURRENT_STREAMS = 1;

/**
 * 握手的时限（#724）：连上之后这么久还没有完成握手（发来合格的 Hello、认证通过、登记上）的连接被关掉，不论卡在哪一步：不发任何东西、
 * 只发半条消息、开了流不发 Hello。真实的 Agent 连上就发 Hello，认证是一次查库，10 秒绰绰有余。
 */
const AGENT_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * 握手那一条消息（Hello）的大小上限（#724）：1 MiB，认证通过之后才用正常的上限（{@link AGENT_MESSAGE_MAX_BYTES}）。Hello 里是名称、版本、
 * 已装的节点包和开发包的清单、能力，几十到几百个节点包也只有几十 KiB。没有认证的连接不能让控制面为它留 80 MiB 的缓冲区：
 * 连接库按声明的长度收一条消息，所以在它之前先看一眼长度前缀（{@link FramedHelloReader}）。
 */
const AGENT_HANDSHAKE_MAX_BYTES = 1024 * 1024;

/** 握手没通过、已经回复的请求上，最多再收下（收下就丢掉）这么多字节；再多就断开连接。 */
export const AGENT_AFTER_REPLY_READ_BYTES = AGENT_HANDSHAKE_MAX_BYTES * 2;

const HANDSHAKE_CLOSE_MS = 100;

/**
 * 同时开着的连接数上限（#724，`net.Server.maxConnections`）：超过的新连接在建立时就被丢掉，不进 HTTP/2。真实的 Agent 一台一条连接，
 * 几千台也在它以内；它是兜底，防的是没有认证的连接把文件描述符和内存占满。部署上仍建议由前面的防火墙、代理只放内网的 Agent 进来
 * （用户文档「部署控制面」）。
 */
const AGENT_MAX_CONNECTIONS = 4096;

export type { HandshakeTimers };

/** 握手的时限到了、这条连接已经被关掉：还在进行的认证、登记不再继续。 */
const handshakeExpiredError = () => new ConnectError("handshake timed out", Code.DeadlineExceeded);

/** 握手之前就被拒绝或关闭的连接：只有来源地址和原因（没有认证，不知道是谁；不带任何消息的内容）。 */
interface PreHandshakeRefusal {
	source: string;
	reason:
		| "handshake_timeout"
		| "too_many_connections"
		| "too_many_unauthenticated"
		| "too_many_unauthenticated_from_source"
		| HandshakeRefusal;
}

/** 一条消息超过上限、这条连接被关闭：只有哪台 Agent、来源地址、声明的大小和上限，没有消息的任何内容。 */
interface MessageTooLarge {
	/** 哪台 Agent；握手（Hello）之前还不知道。 */
	agent: string | undefined;
	/** 连接的来源地址。 */
	source: string;
	/** 消息声明的大小（字节）。 */
	size: number;
	/** 当时的上限（字节）。 */
	limit: number;
}

export interface AgentGatewayOptions {
	host: string;
	port: number;
	hub: AgentHub;
	handler?: AgentSessionHandler;
	/** Hello 里的凭据怎么认（只认按台签发的 Agent 凭据，src/agents/agent-auth.ts）。 */
	authenticator: AgentAuthenticator;
	onError?: (error: unknown) => void;
	/**
	 * Agent 发来的单条消息最多多少字节（默认 {@link AGENT_MESSAGE_MAX_BYTES}）。超过的这一台 Agent 的流以 `resource_exhausted`
	 * 结束（别的 Agent 的流不受影响）：库读到 5 字节的长度前缀、发现声明的长度超过上限就拒绝，不会先把整条收齐。
	 */
	readMaxBytes?: number;
	/** 一条消息超过上限、这条连接被关闭时调用（写一行日志用）。 */
	onMessageTooLarge?: (event: MessageTooLarge) => void;
	/** 握手的时限（默认 {@link AGENT_HANDSHAKE_TIMEOUT_MS}）。 */
	handshakeTimeoutMs?: number;
	/** 握手那一条消息的大小上限（默认 {@link AGENT_HANDSHAKE_MAX_BYTES}，也是能设的最大值）。 */
	handshakeMaxBytes?: number;
	/** 握手被控制面拒绝时调用（写一行日志用；调用方要按来源限频）。 */
	onSessionRejected?: (event: { agent: string; source: string; message: string }) => void;
	/** 同时开着的连接数上限（默认 {@link AGENT_MAX_CONNECTIONS}）。 */
	maxConnections?: number;
	/** 同一个来源上同时没完成握手的连接数上限（默认 {@link AGENT_MAX_PREHANDSHAKE_PER_SOURCE}）。 */
	maxPrehandshakePerSource?: number;
	/** 所有来源合计同时没完成握手的连接数上限（默认 {@link AGENT_MAX_PREHANDSHAKE}）。 */
	maxPrehandshake?: number;
	/** 握手时限的计时器（默认 `setTimeout`/`clearTimeout`）：测试里换成可以手动触发的，不靠真实的等待。 */
	handshakeTimers?: HandshakeTimers;
	authSlots?: AuthSlots;
	connectionBudget?: ConnectionBudget;
	now?: () => number;
	/** 握手之前的连接被拒绝或关闭时调用（写一行日志用；调用方要按来源限频：没有认证的连接可以重复这件事）。 */
	onPreHandshakeRefused?: (event: PreHandshakeRefusal) => void;
	/** 一条请求处理不了、只关掉这一条请求时调用（写一行日志用；调用方要按来源限频）。 */
	onRequestRejected?: (event: { source: string; code: string }) => void;
	/** 监听成功之后，服务器对象上出了错（接受连接时的系统错误）时调用（写一行日志用；调用方要限频）。 */
	onServerError?: (error: Error) => void;
	/** 控制面给人用的地址（拒绝版本太旧的 Agent 时，报错里的安装命令用它）。 */
	controlPlaneUrl?: () => string;
	/** 版本太旧的 Agent 握手被拒绝时调用（写一行日志用）。 */
	onBelowMinimum?: (event: { project: string; agent: string; message: string }) => void;
	/** 连接保活（默认值见 ./session-keepalive.ts）；测试里缩短间隔、换成手动推进的时钟。 */
	keepalive?: KeepaliveOptions;
	/** 保活因为对端没有应答而销毁一条连接时调用（写一行日志用；调用方要按来源限频）。 */
	onKeepaliveDestroyed?: (event: { source: string }) => void;
	/** 握手之后 Agent 发来的一条消息里运行中的任务、动作字段或指标标签太多、多出的没有收下时调用（写一行日志用；调用方要限频）。 */
	onListLimited?: (event: { project: string; agent: string; what: LimitedList }) => void;
}

/** 这次连接的来源地址（ADR 0019：没有显式配置对外地址的 Agent 以它为对外地址）。 */
const remoteAddressKey = createContextKey<string | undefined>(undefined, {
	description: "agent connection source address",
});

/** 握手上限的错误：文字和连接库的一样，{@link tooLargeSize} 一并认得。 */
const tooLargeMessage = (size: number, limit: number) =>
	`message size ${size} is larger than configured readMaxBytes ${limit}`;

/**
 * 连接库读请求流时遇到的「消息超过 `readMaxBytes`」（或第一条消息的读取对握手消息报的同样的错）：是的话返回声明的大小和当时的
 * 上限，不是返回 null。库的错误文字是 `message size <声明的大小> is larger than configured readMaxBytes <上限>`，错误码 `resource_exhausted`。
 * 网关不接受压缩（`acceptCompression: []`），所以没有「解压之后才超限」这一种：大小总是线上的长度前缀声明的。
 */
function tooLargeSize(error: unknown): { size: number; limit: number } | null {
	const refusal = helloSizeRefusal(error);
	if (refusal !== undefined) return refusal;
	if (!(error instanceof ConnectError) || error.code !== Code.ResourceExhausted) return null;
	const found = /^message size (\d+) is larger than configured readMaxBytes (\d+)/.exec(
		error.rawMessage,
	);
	return found ? { size: Number(found[1]), limit: Number(found[2]) } : null;
}

/** 握手完成时调用（清掉这条连接的握手时限、不再算没握手的连接）。 */
const handshakeDoneKey = createContextKey<() => void>(() => {}, {
	description: "agent connection handshake done",
});
const handshakeRequestKey = createContextKey<HandshakeRequest | undefined>(undefined, {
	description: "agent handshake request",
});
/** 握手的时限已经到了（连接被关）：之后这条流不能再登记、上线。 */
const handshakeExpiredKey = createContextKey<() => boolean>(() => false, {
	description: "agent connection handshake expired",
});

/** proto 的 RunningTask（Hello、Heartbeat 里 Agent 手上的任务）。 */
export const runningTaskRef = (t: { taskId: string; attempt: number; started: boolean }) => ({
	taskId: t.taskId,
	attempt: t.attempt,
	started: t.started,
});

interface HandshakeArgs {
	options: AgentGatewayOptions;
	authGate: AuthSlots["gate"];
	inbound: AsyncIterator<AgentMessage>;
	request: HandshakeRequest | undefined;
	context: HandlerContext;
	source: string;
	valid: () => boolean;
	reportTooLarge: (error: unknown, agent?: string) => boolean;
}

/** 握手完成之后在线期间还要用的：连接、出站队列、名称和 Hello 里的运行中任务（完整的 Hello 不留）。 */
interface Online {
	conn: AgentConnection;
	outbox: AsyncQueue<ServerMessage>;
	name: string;
	running: RunningTaskRef[];
	limited: LimitedList | undefined;
}

function dropHelloContents(hello: Hello): void {
	hello.token = "";
	hello.agentVersion = "";
	hello.os = "";
	hello.arch = "";
	hello.peer = undefined;
	hello.installedPackages = [];
	hello.devPackages = [];
	hello.capabilities = [];
	hello.runningTasks = [];
}

/** 读 Hello、认证、登记：完整的 Hello 只在这个函数里可达。 */
async function handshake(args: HandshakeArgs): Promise<Online> {
	const { options, authGate, inbound, request, context, source, valid, reportTooLarge } = args;
	let helloReceivedAt: ReturnType<AgentHub["now"]>;
	let hello: Hello;
	let received: Hello | undefined;
	let helloName: string;
	let helloRunning: RunningTaskRef[];
	let outcome: Extract<AuthOutcome, { ok: true }>;
	let helloLimited: LimitedList | undefined;
	try {
		// 握手之前的第一条消息就超过上限：还不知道是哪台 Agent，写来源地址；这个错误本身就让流以对应的状态结束。
		const first = await inbound.next().catch((error: unknown) => {
			reportTooLarge(error);
			throw error;
		});
		const greeting = first.done
			? undefined
			: storable(
					first.value,
					options.onListLimited &&
						((notes) => {
							helloLimited = limitedList(notes);
						}),
				);
		if (greeting?.body.case !== "hello") {
			throw new ConnectError("first message must be Hello", Code.InvalidArgument);
		}
		// 收到 Hello 的控制面时间：这次连接的折算关系和第一次时钟偏差都按它算（ADR 0018）。
		helloReceivedAt = options.hub.now();
		hello = greeting.body.value;
		received = first.done || first.value.body.case !== "hello" ? undefined : first.value.body.value;
		helloName = hello.name;
		helloRunning = hello.runningTasks.map(runningTaskRef);
		if (!hello.name) throw new ConnectError("Hello.name is required", Code.InvalidArgument);
		// Agent 的名称是身份，显示在命令行、控制台和场景里：和令牌的名称、显示名同一个检查（#670），不合格的连接不让上来。
		// 这一步在认证之前：认证拒绝连接的报错里带着 Hello 的名称（回给 Agent、Agent 每次重连都打到自己的标准错误上），
		// 不合格的名称不能经它们原样回显出去；报错本身只说是哪一类问题，不带名称。
		if (!withinBytes(hello.name, HELLO_NAME_BYTES)) {
			throw new ConnectError(
				`Hello.name 不合格：Agent 的名称不能超过 ${AGENT_NAME_MAX_LENGTH} 个字符`,
				Code.InvalidArgument,
			);
		}
		if (!withinBytes(hello.token, HELLO_TOKEN_BYTES)) {
			throw new ConnectError(unknownTokenMessage(), Code.Unauthenticated);
		}
		const nameIssue = nameProblem(hello.name);
		if (nameIssue !== undefined) {
			throw new ConnectError(
				`Hello.name 不合格：${describeNameProblem("Agent 的名称", nameIssue)}`,
				Code.InvalidArgument,
			);
		}
		if (isDotSegment(hello.name)) {
			throw new ConnectError(
				`Hello.name 不合格：${dotSegmentMessage("Agent 的名称")}`,
				Code.InvalidArgument,
			);
		}
		if ([...hello.name].length > AGENT_NAME_MAX_LENGTH) {
			throw new ConnectError(
				`Hello.name 不合格：Agent 的名称不能超过 ${AGENT_NAME_MAX_LENGTH} 个字符`,
				Code.InvalidArgument,
			);
		}
		// 项目和名字从凭据得出：Agent 凭据按台签发，Hello.name 和它不一致、吊销的、停用的 Agent 都在这里拒绝。
		const deadline = request?.beginAuth();
		let authenticated: AuthOutcome;
		try {
			authenticated = await options.authenticator.authenticate(
				hello.token,
				hello.name,
				request === undefined ? undefined : { signal: request.signal, gate: authGate, deadline },
			);
		} catch (error) {
			if (request?.settled) throw handshakeExpiredError();
			if (isAuthBusy(error)) {
				throw new ConnectError(HANDSHAKE_BUSY_MESSAGE, Code.Unavailable);
			}
			throw error;
		}
		if (!authenticated.ok) {
			throw new ConnectError(
				authenticated.message,
				authenticated.code === "unauthenticated" ? Code.Unauthenticated : Code.PermissionDenied,
			);
		}
		if (request !== undefined && !request.markAuthenticated()) throw handshakeExpiredError();
		outcome = authenticated;
	} finally {
		request?.endAuth();
	}
	if (!valid()) throw handshakeExpiredError();

	// 版本低于最低支持版本（上一个 Release，#436）：拒绝，报错里写怎么手动升级（它连不上也就不会自更新）。
	// 在认证之后：只有认得出是哪个项目的哪台 Agent 才记到它的 Agent 页上，没有凭据的连接不能往别人的页面上写。
	if (belowMinimumAgentVersion(hello.agentVersion, options.hub.minAgentVersion)) {
		const message = belowMinimumMessage(
			hello.name,
			hello.agentVersion,
			options.controlPlaneUrl?.() ?? "<控制面地址>",
			options.hub.minAgentVersion,
		);
		options.hub.recordBelowMinimum(
			{ project: outcome.project, name: hello.name },
			hello.agentVersion,
			message,
		);
		options.onBelowMinimum?.({ project: outcome.project, agent: hello.name, message });
		throw new ConnectError(message, Code.FailedPrecondition);
	}

	// 最低支持的版本起每条 Hello 都带时钟读数：没带的不是正常的 Agent，这次连接的时间没法折算，不让上来。
	const helloClock = agentClockReading(hello);
	if (helloClock === undefined) {
		throw new ConnectError(
			"Hello 没有带时钟读数（monotonic_ms 为 0）：不是控制面支持的 Agent 版本",
			Code.InvalidArgument,
		);
	}

	const outbox = new AsyncQueue<ServerMessage>();
	let conn: AgentConnection;
	try {
		conn = await options.hub.attach(
			outcome.project,
			hello.name,
			{
				agent_version: hello.agentVersion,
				os: hello.os,
				arch: hello.arch,
				slots: hello.slots > 0 ? hello.slots : DEFAULT_SLOTS,
				installed_packages: hello.installedPackages.map((p) => ({
					name: p.name,
					version: p.version,
				})),
				// 开发包清单（#1215）：新方案的 Agent（版本和控制面一致，和 ADR 0014 派新任务同一个前提）在 Welcome
				// 之后用 DevPackages 单独上报，这里整个不传这个键——库里保持「缺键＝从未收到过上报」，等 DevPackages 到了
				// 再写。传 `[]` 会把「未知」写成「已知没有」，三态就再也分不开了，重连一次清单还会被抹掉。
				// 旧 Agent（版本不一致、空串或没带）仍然把清单填在 Hello 里：照旧从 Hello 取，行为和以前一样。
				...(hello.agentVersion === options.hub.version
					? {}
					: { dev_packages: hello.devPackages.map(devPackageInfo) }),
				capabilities: hello.capabilities.map((c) => ({ name: c.name, version: c.version })),
				...(hello.peer && {
					peer: {
						port: hello.peer.port,
						public_address: hello.peer.publicAddress,
						listen_error: hello.peer.listenError,
					},
				}),
				source_address: source,
			},
			outbox,
			helloClock,
			helloReceivedAt,
			outcome.auth,
			(tx) => options.authenticator.recheck(outcome.auth, helloName, outcome.project, tx),
			valid,
		);
	} catch (error) {
		// 登记期间握手失效：hub 没有发布新连接、没有动同名的旧连接（见 AgentHub.attach 的 stillValid）。
		if (error instanceof HandshakeNoLongerValid) throw handshakeExpiredError();
		// 同名的连接还活着（#848 起只有带 Agent 凭据的连接，原连接不受影响），或者登记之前再看一遍时已经没有资格。
		if (error instanceof AgentConnectionRefused) {
			throw new ConnectError(
				error.message,
				error.code === "unauthenticated" ? Code.Unauthenticated : Code.PermissionDenied,
			);
		}
		if (isBusy(error)) throw new ConnectError(HANDSHAKE_BUSY_MESSAGE, Code.Unavailable);
		throw error;
	}
	// 遥测累计 ack 的能力位（#1166）：记在连接上，欢迎消息按它回填，发 ack 前也只看它。
	conn.telemetryAcks = hello.telemetryAcks;
	// 握手的时限在登记的期间到了（连接已经关了，或者这条流已经取消）：登记已经做了的部分收回来，不上线、不调 onOnline。
	// 这一步和下面的「握手完成」之间没有 await：时限的计时器要么在这之前触发（这里看得见），要么在握手完成之后（不再管这条连接）。
	if (!valid()) {
		await options.hub.detach(conn).catch((error) => options.onError?.(error));
		throw handshakeExpiredError();
	}
	// 握手完成：从这里起这条连接是认证过的、登记上了的 Agent，不再受握手的时限和没握手的连接数管（#724）。
	context.values.get(handshakeDoneKey)();
	context.signal.addEventListener("abort", () => conn.close());
	// 握手收到的清单和令牌不再需要：流的读取一侧可能还在引用刚收到的那条消息，清掉大的部分，不让它留到下一条消息到来。
	for (const message of new Set([hello, received])) if (message) dropHelloContents(message);
	return {
		conn,
		outbox,
		name: helloName,
		running: helloRunning,
		limited: helloLimited,
	};
}

/**
 * Agent 网关服务实现：每个 Session 调用是一个 Agent 的双向流。
 * 第一条消息必须是 Hello；握手后出站消息走连接自己的队列，控制面可以随时推送。
 */
function gatewayService(
	options: AgentGatewayOptions,
	authGate: AuthSlots["gate"],
	decodeFrame: FrameDecoder,
): ServiceImpl<typeof AgentGateway> {
	return {
		async *session(
			requests: AsyncIterable<AgentMessage>,
			context: HandlerContext,
		): AsyncIterable<ServerMessage> {
			const inbound = requests[Symbol.asyncIterator]();
			const source = sourceAddress(context.values.get(remoteAddressKey));
			const request = context.values.get(handshakeRequestKey);
			/** 读请求流时遇到消息超过上限：报告（只有哪台 Agent、来源地址、大小和上限）；是返回 true。 */
			const reportTooLarge = (error: unknown, agent?: string): boolean => {
				const found = tooLargeSize(error);
				if (found) {
					options.onMessageTooLarge?.({ agent, source, size: found.size, limit: found.limit });
				}
				return found !== null;
			};
			const expired = context.values.get(handshakeExpiredKey);
			// 握手还有效：没超时、这条流没被取消（认证是异步的，取消和超时都可能发生在它的期间）。登记之前、登记里面、登记之后都用它。
			const valid = () => !expired() && !context.signal.aborted && request?.settled !== true;
			// 握手要用到完整的 Hello（名称、清单、令牌），都在 {@link handshake} 里用完；之后在线期间的循环只带这几个字段。
			const online = await handshake({
				options,
				authGate,
				inbound,
				request,
				context,
				source,
				valid,
				reportTooLarge,
			});
			const { conn, outbox, running } = online;
			const helloName = online.name;
			if (online.limited !== undefined) {
				options.onListLimited?.({ project: conn.project, agent: conn.name, what: online.limited });
			}

			// 入站消息在后台逐条处理；请求流结束或断线时注销连接。消息超过上限时记下这个错误：注销连接、出站队列结束之后，
			// 这条流以它（resource_exhausted）结束，Agent 看得到明确的错误，不是悄悄断开。
			let tooLarge: unknown;
			let rejection: AgentSessionRejected | undefined;
			const guard = request?.guard;
			void (async () => {
				try {
					if (options.handler) await options.handler.onOnline(conn, running);
					else
						conn.welcome(
							create(ServerMessageSchema, {
								body: { case: "welcome", value: { reportDevPackages: true } },
							}),
							options.hub.now(),
						);
					for (;;) {
						const next = await inbound.next();
						if (next.done || conn.closed) break;
						// 握手之后连接库交来的只是一个标记；这一条消息的内容在守卫手里，在这里解码。
						const claim = guard?.take();
						if (claim?.voided) continue;
						let reason: SettleReason = "failed";
						try {
							let limited: LimitedList | undefined;
							const message = storable(
								claim === undefined ? next.value : decodeFrame(claim.payload),
								options.onListLimited &&
									((notes) => {
										limited = limitedList(notes);
									}),
							);
							try {
								if (message.body.case === "heartbeat") {
									const reported = message.body.value.runningTasks;
									const kept = limitRunningTasks(reported, conn.info.slots);
									if (kept.length < reported.length) limited ??= "running_tasks";
									message.body.value.runningTasks = [...kept];
									// 每次心跳更新时钟偏差；没带读数的心跳（协议里的 0）不改变保存的值。
									const reading = agentClockReading(message.body.value);
									if (reading) await options.hub.recordClock(conn, reading, options.hub.now());
								}
								if (limited !== undefined) {
									options.onListLimited?.({
										project: conn.project,
										agent: conn.name,
										what: limited,
									});
								}
								await options.handler?.onMessage(conn, message);
								reason = "processed";
							} catch (error) {
								// 一条消息处理失败（例如写库失败）不关闭这条流：这台 Agent 上其他任务的上报照常处理（#207）。
								// 结果没有落定时关闭，Agent 重连后重发（AgentSessionHandler.onMessage）。
								if (message.body.case === "result" || conn.closed) throw error;
								options.onError?.(error);
							}
						} finally {
							if (claim !== undefined) guard?.settle(claim, reason);
						}
					}
				} catch (error) {
					if (error instanceof AgentSessionRejected) {
						rejection = error;
						options.onSessionRejected?.({
							agent: helloName,
							source,
							message: error.message,
						});
					} else if (reportTooLarge(error, helloName)) tooLarge = error;
					else if (!conn.closed) options.onError?.(error);
				} finally {
					// 入站结束就立刻结束这条连接，不等离线记录写完。
					guard?.close();
					conn.close();
					await options.hub.detach(conn).catch((error) => options.onError?.(error));
				}
			})();

			yield* outbox;
			if (rejection) throw new ConnectError(rejection.message, rejection.code);
			if (tooLarge) throw tooLarge;
		},
	};
}

/**
 * 在独立端口上启动 Agent 网关：明文 HTTP/2（h2c）上的 Connect 路由，
 * 同时支持 gRPC、gRPC-Web 和 Connect 协议，tonic 客户端按标准 gRPC 连接。
 * 与 HTTP API 分开监听，因为 HTTP API 需要服务浏览器的 HTTP/1.1 请求。
 */
export async function startAgentGateway(options: AgentGatewayOptions): Promise<AgentGatewayServer> {
	const readMaxBytes = options.readMaxBytes ?? AGENT_MESSAGE_MAX_BYTES;
	// 消息的长度前缀是 4 个字节：上限不能是 0、小数，也不能比它能表示的还大。
	if (!Number.isSafeInteger(readMaxBytes) || readMaxBytes < 1 || readMaxBytes > 0xffffffff) {
		throw new RangeError(
			`Agent 网关的 readMaxBytes 要是 1 到 4294967295 的整数，不是 ${readMaxBytes}`,
		);
	}
	if (
		options.handshakeMaxBytes !== undefined &&
		options.handshakeMaxBytes > AGENT_HANDSHAKE_MAX_BYTES
	) {
		throw new RangeError(
			`Agent 网关的 handshakeMaxBytes 不能超过 ${AGENT_HANDSHAKE_MAX_BYTES}，不是 ${options.handshakeMaxBytes}`,
		);
	}
	const handshakeTimeoutMs = options.handshakeTimeoutMs ?? AGENT_HANDSHAKE_TIMEOUT_MS;
	// 握手那一条的上限不会比整条流的上限还大（部署者把整条流的上限设得更小时以它为准）。
	const handshakeMaxBytes = Math.min(
		options.handshakeMaxBytes ?? AGENT_HANDSHAKE_MAX_BYTES,
		readMaxBytes,
	);
	const maxPrehandshakePerSource =
		options.maxPrehandshakePerSource ?? AGENT_MAX_PREHANDSHAKE_PER_SOURCE;
	const maxPrehandshake = options.maxPrehandshake ?? AGENT_MAX_PREHANDSHAKE;
	for (const [name, value] of [
		["maxPrehandshakePerSource", maxPrehandshakePerSource],
		["maxPrehandshake", maxPrehandshake],
	] as const) {
		if (!Number.isSafeInteger(value) || value < 1) {
			throw new RangeError(`Agent 网关的 ${name} 要是不小于 1 的整数，不是 ${value}`);
		}
	}
	const limitProblem = prehandshakeLimitProblem(maxPrehandshake, maxPrehandshakePerSource, {
		total: "maxPrehandshake",
		perSource: "maxPrehandshakePerSource",
	});
	if (limitProblem !== undefined) throw new RangeError(`Agent 网关的 ${limitProblem}`);
	const timers: HandshakeTimers = options.handshakeTimers ?? {
		// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
		set: (callback, ms) => setTimeout(callback, ms).unref(),
		clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
	};
	// 没完成握手的连接：来源、握手时限的计时器。完成握手、连接关了、被拒绝都从这里拿掉。
	const pending = new Map<http2.ServerHttp2Session, { source: string; timer: unknown }>();
	// 握手时限到了、被关掉的连接：这条连接上还在进行的认证、登记完成之后不能再上线（{@link handshakeExpiredKey}）。
	const expired = new WeakSet<http2.ServerHttp2Session>();
	const now = options.now ?? (() => performance.now());
	const slots =
		options.authSlots ??
		new AuthSlots({ ...DEFAULT_AUTH_SLOTS, now, timers: options.handshakeTimers });
	const budget = options.connectionBudget ?? new ConnectionBudget();
	const requests = new WeakMap<http2.Http2ServerRequest, HandshakeRequest>();
	const pendingBySource = new Map<string, number>();
	// 每条连接一份输入缓冲登记（这条连接上所有流共用）。
	const inputs = new WeakMap<object, InputRegistry>();
	const registryOf = (req: http2.Http2ServerRequest): InputRegistry => {
		const key: object = req.stream.session ?? req.socket;
		let registry = inputs.get(key);
		if (registry === undefined) {
			registry = new InputRegistry();
			inputs.set(key, registry);
		}
		return registry;
	};
	const settle = (session: http2.ServerHttp2Session): boolean => {
		const entry = pending.get(session);
		if (entry === undefined) return false;
		timers.clear(entry.timer);
		pending.delete(session);
		const left = (pendingBySource.get(entry.source) ?? 1) - 1;
		if (left <= 0) pendingBySource.delete(entry.source);
		else pendingBySource.set(entry.source, left);
		return true;
	};
	/** 握手完成：这条连接不再算没握手的；第一次完成时放开同时能处理的请求数（出错不影响握手）。 */
	const completeHandshake = (session: http2.ServerHttp2Session) => {
		if (!settle(session)) return;
		if (session.destroyed || session.closed) return;
		try {
			session.settings({ maxConcurrentStreams: AGENT_MAX_CONCURRENT_STREAMS });
		} catch {
			// 这条连接继续只处理一个请求：官方 Agent 本来就只开一个。
		}
	};
	const router = createConnectRouter({
		readMaxBytes,
		binaryOptions: GATEWAY_BINARY_OPTIONS,
		// 不接受压缩（库默认接受 gzip 和 br）：压缩让一条线上很小的消息就把内存真的写到接近上限，而且在握手之前就能做。
		// 不压缩的时候，只发长度前缀的流按声明的长度留出的缓冲区没有写过，不占物理内存。Agent 从不压缩（tonic 没开压缩特性）。
		// 带 `grpc-encoding` 的请求以 unimplemented 拒绝，不解压。
		acceptCompression: [],
	});
	router.service(
		AgentGateway,
		gatewayService(options, slots.gate, createFrameDecoder(readMaxBytes)),
	);
	const routes = new Map(router.handlers.map((route) => [route.requestPath, route] as const));
	const contextValues = (req: http2.Http2ServerRequest) => {
		const session = req.stream.session as http2.ServerHttp2Session | undefined;
		return createContextValues()
			.set(remoteAddressKey, req.socket.remoteAddress)
			.set(handshakeDoneKey, () => session && completeHandshake(session))
			.set(handshakeRequestKey, requests.get(req))
			.set(handshakeExpiredKey, () => session !== undefined && expired.has(session));
	};
	/**
	 * 处理不了的请求：完成握手之后的连接上只结束这一个请求，这条连接上别的请求和别的连接不受影响；完成握手之前的连接整条断开。
	 * 经调用方的回调记一行（只有来源地址和错误码）。
	 * 来源地址是请求开始时读到的（失败时流可能已经不在连接上，读不到）；错误码经 {@link safeErrorCode} 过滤。
	 */
	const rejectRequest = (req: http2.Http2ServerRequest, source: string, reason: unknown) => {
		options.onRequestRejected?.({ source, code: safeErrorCode(reason) });
		// 还没完成过握手的连接：整条连接断开，不依赖只结束这个请求的通知发得出去。
		const session = req.stream.session as http2.ServerHttp2Session | undefined;
		if (session !== undefined && pending.has(session)) {
			session.destroy();
			return;
		}
		if (!req.stream.closed) req.stream.close(http2.constants.NGHTTP2_PROTOCOL_ERROR);
	};
	/** 处理一条请求；失败（同步的、异步的）都经 {@link rejectRequest}，来源地址是调用方在请求开始时读到的。 */
	const handler = (
		req: http2.Http2ServerRequest,
		res: http2.Http2ServerResponse,
		source: string,
	) => {
		const route = routes.get(req.url.split("?", 2)[0] ?? "");
		if (route === undefined) {
			res.writeHead(404);
			res.end();
			return;
		}
		const owner = requests.get(req);
		route(universalRequestFromNodeRequest(req, res, undefined, contextValues(req)))
			.then((reply) => {
				const write = () => universalResponseToNodeResponse(reply, res);
				return owner === undefined ? write() : owner.deliver(write);
			})
			.catch((reason: unknown) => {
				// 对端取消不算失败。
				if (ConnectError.from(reason).code === Code.Aborted) return;
				rejectRequest(req, source, reason);
			});
	};
	// 每条连接上同时能处理的请求数：刚连上时一个，完成握手之后才放开。
	const server = http2.createServer(
		{ settings: { maxConcurrentStreams: AGENT_INITIAL_CONCURRENT_STREAMS } },
		(req, res) => {
			// 请求一开始就读来源地址：之后失败时用它，不再去读连接。
			const source = sourceAddress(req.socket.remoteAddress);
			// 连接库读请求体用的是 `req.iterator()`。
			const target = req as unknown as {
				iterator: (options?: object) => AsyncIterable<Uint8Array>;
			};
			const original = target.iterator.bind(req);
			let iteratorOptions: object | undefined;
			const request = new HandshakeRequest({
				req,
				res,
				source,
				now,
				timers,
				requestMs: handshakeTimeoutMs,
				closeMs: HANDSHAKE_CLOSE_MS,
				slots,
				budget: budget.stream(source),
				body: () => original(iteratorOptions),
				reader: {
					readMaxBytes: handshakeMaxBytes,
					helloMaxBytes: Math.min(budget.helloMaxBytes, handshakeMaxBytes),
					tooLargeMessage,
					helloTooLargeMessage: HELLO_TOO_LARGE_MESSAGE,
				},
				afterReplyBytes: AGENT_AFTER_REPLY_READ_BYTES,
				frames: { readMaxBytes, tooLargeMessage, registry: registryOf(req) },
				reject: rejectRequest,
				onRefused: ({ source: from, reason }) =>
					options.onPreHandshakeRefused?.({ source: from, reason }),
			});
			requests.set(req, request);
			target.iterator = (iterOptions) => {
				iteratorOptions = iterOptions;
				return request.reader.iterator();
			};
			try {
				handler(req, res, source);
			} catch (reason) {
				rejectRequest(req, source, reason);
			}
		},
	);
	server.maxConnections = options.maxConnections ?? AGENT_MAX_CONNECTIONS;
	// 超过连接数上限的新连接在建立时就被丢掉（Node 的 `drop` 事件）：没有 HTTP/2 的会话可言，只有来源地址。
	server.on("drop", (data) => {
		options.onPreHandshakeRefused?.({
			source: sourceAddress(data?.remoteAddress),
			reason: "too_many_connections",
		});
	});
	const sessions = new Set<http2.ServerHttp2Session>();
	const keepaliveSettings = {
		intervalMs: options.keepalive?.intervalMs ?? KEEPALIVE_INTERVAL_MS,
		timeoutMs: options.keepalive?.timeoutMs ?? KEEPALIVE_TIMEOUT_MS,
		hardCapMs: PROBE_HARD_CAP_MS,
		clock: options.keepalive?.clock ?? realKeepaliveClock,
	};
	// 观测探测的处理延迟：监听成功之后才开始，关闭时停（连接都在这之后才会来）。
	let timing: { awakeMs(from: number, to: number): number } | undefined = options.keepalive?.timing;
	let probeTiming: ProbeTiming | undefined;
	server.on("session", (session) => {
		const source = sourceAddress(session.socket.remoteAddress);
		// 同一个来源上没握手的连接太多：这一条不要。
		if ((pendingBySource.get(source) ?? 0) >= maxPrehandshakePerSource) {
			options.onPreHandshakeRefused?.({ source, reason: "too_many_unauthenticated_from_source" });
			session.destroy();
			return;
		}
		// 所有来源合计没握手的连接太多：这一条不要，已经在握手的不受影响。
		if (pending.size >= maxPrehandshake) {
			options.onPreHandshakeRefused?.({ source, reason: "too_many_unauthenticated" });
			session.destroy();
			return;
		}
		sessions.add(session);
		session.on("close", () => {
			sessions.delete(session);
			settle(session);
		});
		// 握手的时限：到点还没完成握手就关掉（不发任何东西、只发半条消息、开了流不发 Hello 都一样）。
		const timer = timers.set(() => {
			if (!pending.has(session)) return;
			// 先标记再关：认证、登记是异步的，这条连接上还在进行的握手完成之后看这个标记，不再上线。
			expired.add(session);
			options.onPreHandshakeRefused?.({ source, reason: "handshake_timeout" });
			session.destroy();
		}, handshakeTimeoutMs);
		pending.set(session, { source, timer });
		pendingBySource.set(source, (pendingBySource.get(source) ?? 0) + 1);
		// 连接保活：对没握手的连接也一样。
		startSessionKeepalive(
			session,
			timing ?? { awakeMs: (from, to) => to - from },
			keepaliveSettings,
			() => options.onKeepaliveDestroyed?.({ source }),
		);
	});

	// 监听不了时的说明只有变量名、端口和错误码（util/listen-error.ts）：Node 的报错会把监听地址原样带出来。
	await listening(
		"grpc",
		options.port,
		() =>
			new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(options.port, options.host, () => {
					server.off("error", reject);
					// 监听成功之后的错误也写一行日志。
					server.on("error", (error) => options.onServerError?.(error));
					resolve();
				});
			}),
	);
	const { port } = server.address() as AddressInfo;
	if (timing === undefined) {
		probeTiming = startProbeTiming(keepaliveSettings.clock, PROBE_HARD_CAP_MS * 2);
		timing = probeTiming;
	}

	return {
		url: `http://${formatHost(options.host)}:${port}`,
		async close() {
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			for (const session of sessions) session.destroy();
			probeTiming?.stop();
			await closed;
		},
	};
}

function formatHost(host: string): string {
	return host.includes(":") ? `[${host}]` : host;
}
