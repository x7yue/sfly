import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { type Client, Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import {
	type Ack,
	type ActionEventSchema,
	AgentGateway,
	type AgentMessage,
	AgentMessageSchema,
	AgentUpdateState,
	type AssignTask,
	type CancelTask,
	ErrorKind,
	type HelloSchema,
	LogLevel,
	type LogLineSchema,
	LogSource,
	type MetricPointSchema,
	ActionResult as ProtoActionResult,
	type ServerMessage,
	TaskAction,
	TaskStatus,
	type Welcome,
} from "@sfly/proto";
import type { ActionResult } from "@sfly/schema";
import packageJson from "../../package.json" with { type: "json" };
import type { ActionSummaryEvent } from "../../src/actions/action-summary.js";
import { HANDSHAKE_BUSY_MESSAGE } from "../../src/db/engine-waits.js";
import { limitOf } from "../../src/gateway/field-quota.js";
import { sortKeysDeep } from "./secret-forms.js";

/**
 * 假 Agent 默认上报的版本：控制面的默认版本（package.json）。版本与控制面不一致的 Agent 不会被派任务（ADR 0014），
 * 控制面用 `version` 覆盖了版本号的测试要自己传 `agentVersion`。
 */
const DEFAULT_AGENT_VERSION = packageJson.version;

const keyOf = (t: TaskRef) => `${t.taskId}:${t.attempt}`;

/** {@link FakeAgent.sync} 上报的不存在的任务：控制面忽略它，只回 Ack。 */
const SYNC_TASK_ID = "00000000-0000-4000-8000-000000000000";

/** 可推送的异步队列，作为双向流的请求流。 */
class Outbox<T> implements AsyncIterable<T> {
	#items: T[] = [];
	#wake: (() => void) | undefined;
	#ended = false;

	push(item: T): void {
		if (this.#ended) throw new Error("outbox already ended");
		this.#items.push(item);
		this.#wake?.();
	}

	end(): void {
		this.#ended = true;
		this.#wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			const item = this.#items.shift();
			if (item !== undefined) {
				yield item;
				continue;
			}
			if (this.#ended) return;
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
			this.#wake = undefined;
		}
	}
}

type Waiter = {
	predicate: (m: ServerMessage) => boolean;
	resolve: (m: ServerMessage) => void;
	reject: (e: unknown) => void;
};

export type TaskResultInit = Extract<
	MessageInitShape<typeof AgentMessageSchema>["body"],
	{ case: "result" }
>["value"];
export type TaskRef = { taskId: string; attempt: number };
export type LogLineInit = MessageInitShape<typeof LogLineSchema>;
export type MetricPointInit = MessageInitShape<typeof MetricPointSchema>;
/** ActionBatch 里的一个事件（动作开始、结束或标记）：用 {@link FakeAgent.actionStart} 等写。 */
export type ActionEventInit = MessageInitShape<typeof ActionEventSchema>;
/**
 * 动作事件发生的时刻：一个数是控制面时间（Unix 毫秒），Agent 时间与它一致；要让 Agent 时间与控制面不一致
 * （时钟偏差、时间跳变），写出两个读数：`{ ...agent.stamp(控制面时间), ts: Agent 时间 }`。
 */
export type ActionTime = number | { ts: number; mono: number };
/** 动作开始、标记的可选项：父动作（不写层级时，有父动作是第 1 层）、字段（按写的先后）。 */
export interface ActionPlace {
	parent?: number;
	depth?: number;
	fields?: Record<string, string>;
}
export { LogLevel, LogSource };
/** 派发的任务；`inputs` 是解析后的 inputs_json（键的顺序和真实的 Agent 一样，见 {@link FakeAgent.nextAssign}）。 */
export type AssignedTask = AssignTask & { inputs: Record<string, unknown> };
export { AgentUpdateState, ErrorKind, TaskStatus };

/** Hello / Heartbeat / TaskStarted / TaskResult 里的时钟字段：Agent 时间和单调时钟读数。 */
export interface AgentClockInit {
	agentTimeUnixMs: bigint;
	monotonicMs: bigint;
}

/**
 * 任意的 Agent 时间（Date、ISO 字符串或 Unix 毫秒）加单调时钟读数（毫秒），展开进 Hello 或传给
 * {@link FakeAgent.heartbeat}：`FakeAgent.connect(url, { name, ...agentClock("2027-09-06T00:00:00Z", 5_000) })`。
 * 任务开始和结束时的读数传给 {@link FakeAgent.started}、`nextAssign({ clock })`、`succeed` / `fail` / `cancelled`。
 * 不带它的消息相当于旧版本 Agent（两个字段都是 0）。
 */
export function agentClock(agentTime: Date | string | number, monotonicMs: number): AgentClockInit {
	return {
		agentTimeUnixMs: BigInt(new Date(agentTime).getTime()),
		monotonicMs: BigInt(monotonicMs),
	};
}

const PROTO_RESULTS: Record<ActionResult, ProtoActionResult> = {
	success: ProtoActionResult.SUCCESS,
	failed: ProtoActionResult.FAILED,
	unfinished: ProtoActionResult.UNFINISHED,
};

const actionFields = (fields: Record<string, string> = {}) =>
	Object.entries(fields).map(([key, value]) => ({ key, value }));

/** {@link FakeAgent.connect} 的 `clock` 选项用的单调时钟读数起点（毫秒）：足够大，早于连接的时刻也折算得出正的读数。 */
const SYNCED_MONOTONIC_MS = 1_000_000_000_000;

export type ServerMessageCase = NonNullable<ServerMessage["body"]["case"]>;
/**
 * Hello 的内容：除了 `name` 都可以不写。
 * 特别地，开发包清单（`devPackages`）#1215 之后不在 Hello 里了，要按新路径上报时用
 * {@link ConnectOptions.devPackages}；写在这里是给旧 Agent 的路径用的。
 */
export type HelloInit = Partial<
	Omit<MessageInitShape<typeof HelloSchema>, "name" | "$typeName" | "$unknown">
> & { name: string };

/** {@link FakeAgent.connect} 的选项。 */
export interface ConnectOptions {
	timeoutMs?: number;
	clock?: { now(): Date };
	preparing?: boolean;
	/**
	 * 开发包清单（#1215）：新方案的 Agent 不再把它放在 Hello 里，而是在收到 Welcome 的 `report_dev_packages`
	 * 之后单独发一条 `DevPackages`。写在这里的清单一连上就按这条路报给控制面；不写就是「没报过」（未知，
	 * 库里的键保持缺失），和真实的 Agent 没扫到开发包、或旧控制面没要求上报时一样。
	 *
	 * 要测旧 Agent 在 Hello 里填清单的路径，把清单写进 {@link HelloInit.devPackages}，并让 `agentVersion`
	 * 与控制面不一致（ADR 0014 的同一个前提）。
	 */
	devPackages?: HelloInit["devPackages"];
	/**
	 * 握手被控制面以「暂时繁忙」拒绝（`Code.Unavailable` + {@link HANDSHAKE_BUSY_MESSAGE}）时，按
	 * {@link HANDSHAKE_RETRY} 退避重连。默认关着：同样的错误也可能是进了控制面之后才忙（认证、登记时数据库忙），
	 * 那时要立刻报出来，不能在这里等。只有调用点确实知道会有并发撞上认证名额时才打开（perf 的 `startFleet`）。
	 */
	retryOnBusy?: boolean;
}

/**
 * 等控制面的消息（Welcome、派发、Ack……）默认等多久：**一条该到的消息**的上限，不是预期的耗时，所以放得宽。
 * 机器忙（CI 的 runner、本机同时跑着别的重活）时控制面处理一条消息可以慢到好几秒，旧的 5 秒在加了人造负载的 e2e 里
 * 三遍有三条因此失败（「no welcome」「no ack」），和被测的东西无关。宽的上限只在失败时才会等满；
 * 比 e2e 的用例时限（30 秒）短：等不到时先报「等的是什么、等了多久」，不是被用例的超时掐断。
 * 断言「没有收到」的写法（{@link FakeAgent.expectNoAssign}、{@link FakeAgent.expectNoCancel}）自己给短的时限，不受它影响。
 */
const AGENT_WAIT_MS = 20_000;

/**
 * 可编程的假 Agent：用真实的 gRPC 协议（HTTP/2）连上控制面的 Agent 网关。
 *
 * - `FakeAgent.connect()` 建立双向流、发送 Hello、等待 Welcome，再像准备好环境的 Agent 一样立即发一次心跳
 *   （{@link FakeAgent.ready}）；`preparing: true` 时停在准备环境；
 * - `send()` 发送任意 AgentMessage；
 * - `next()` / `received` 观察控制面推送的消息；
 * - `close()` 正常结束请求流，`disconnect()` 模拟断线（直接中断连接）。
 *
 * - `nextAssign()` 等待下一个派发的任务（输入已解析为 `inputs`）；
 * - `succeed()` / `fail()` / `report()` 上报任务结果并等待控制面的 Ack。
 *
 * 后续票据在这里继续加可编程行为（延迟、断线重连等）。
 */
/** 给一个控制面（按 gRPC 地址）按名字签发 Agent 凭据的办法：`startTestControlPlane` 登记，`FakeAgent.connect` 用。 */
const credentialIssuers = new Map<string, (name: string) => Promise<string>>();
const issuedCredentials = new Map<string, Promise<string>>();

/** 登记一个控制面的签发办法；同一个名字只签发一次，之后的连接复用它。 */
export function registerCredentialIssuer(
	grpcUrl: string,
	issue: (name: string) => Promise<string>,
): () => void {
	credentialIssuers.set(grpcUrl, issue);
	return () => {
		credentialIssuers.delete(grpcUrl);
		for (const key of issuedCredentials.keys()) {
			if (key.startsWith(`${grpcUrl}\n`)) issuedCredentials.delete(key);
		}
	};
}

/**
 * 每个控制面（按 gRPC 地址）的时钟：`startTestControlPlane` 登记。`FakeAgent.connect` 没传 `clock` 时用它，
 * 所以假 Agent 和真实的 Agent 一样每次 Hello 都带时钟读数（最低支持的 Agent 版本起都带，#436），时钟与控制面一致。
 */
const controlPlaneClocks = new Map<string, { now(): Date }>();

/** 登记一个控制面的时钟；返回撤销登记的函数。 */
export function registerControlPlaneClock(grpcUrl: string, clock: { now(): Date }): () => void {
	controlPlaneClocks.set(grpcUrl, clock);
	return () => {
		if (controlPlaneClocks.get(grpcUrl) === clock) controlPlaneClocks.delete(grpcUrl);
	};
}

/** 系统时钟：没有登记时钟的控制面（例如打包的控制面子进程）的假 Agent 用它。 */
const SYSTEM_CLOCK = { now: () => new Date() };

/**
 * 忘掉这个控制面给这个名字签发过的凭据，之后连接重新签发一次：控制面上的登记被撤掉时，缓存里的旧值已经失效，
 * 再拿它连会被拒（#1139 的 e2e 脚手架要造「没有凭据」「共享令牌」的样子，得先把名字下的 Agent 凭据撤掉）。
 */
export function forgetIssuedCredential(grpcUrl: string, name: string): void {
	issuedCredentials.delete(`${grpcUrl}\n${name}`);
}

/** 这个控制面给这个名字签发的 Agent 凭据（没有登记签发办法的控制面，例如打包的控制面子进程，返回 undefined）。 */
export function credentialFor(grpcUrl: string, name: string): Promise<string> | undefined {
	const issue = credentialIssuers.get(grpcUrl);
	if (issue === undefined) return undefined;
	const key = `${grpcUrl}\n${name}`;
	let token = issuedCredentials.get(key);
	if (token === undefined) {
		token = issue(name);
		issuedCredentials.set(key, token);
	}
	return token;
}

/**
 * 握手被控制面以「控制面暂时繁忙」拒绝之后的重试（#1358）。
 *
 * 控制面的认证名额默认 4 个（`gateway/auth-slots.ts` 的 `DEFAULT_AUTH_SLOTS`），满了不排队、直接回
 * `ConnectError(Code.Unavailable)`；真实 Agent 被拒后按 `agent/src/main_loop.rs` 的 `Rejections` 退避重连
 * （名义值从 `REJECTED_RETRY_MIN` 翻倍到 `REJECTED_RETRY_MAX`，每次实际等的是抖动后的一半到全部），假 Agent 照做：
 * 否则同时连 10 台的负载（`perf/control-plane-load.ts` 的 `AGENTS`）在握手上就被拒，整个负载起不来。
 *
 * 只在调用点打开 {@link ConnectOptions.retryOnBusy} 时用（默认不重试）：控制面进门之后才忙回的是同一个错误，
 * 那种要立刻报出来，不能靠这里等。
 *
 * 数值比真实 Agent 小得多：假 Agent 只在测试与 perf 里用，名额几毫秒到几十毫秒就会空出来。
 * `attempts` 是含第一次在内的总次数（即最多重试 8 次）：名义等待 25、50、100、200、400、500、500、500、500 毫秒，
 * 每次实际等它的一半到全部（抖动只影响这一次等待，翻倍照名义值算），单次不超过 500 毫秒、总和不超过 2.75 秒。
 */
export const HANDSHAKE_RETRY = { minMs: 25, maxMs: 500, attempts: 9 } as const;

/** 第 `failed` 次被拒之后等多久：名义值的一半到全部（照 `main_loop.rs` 的 `jittered`）。 */
const handshakeRetryWait = (failed: number): number => {
	const nominal = Math.min(HANDSHAKE_RETRY.minMs * 2 ** (failed - 1), HANDSHAKE_RETRY.maxMs);
	return nominal / 2 + Math.random() * (nominal / 2);
};

/**
 * 「暂时繁忙」这个拒绝本身：`Code.Unavailable` 加 {@link HANDSHAKE_BUSY_MESSAGE} 那一句。
 * 握手没完成时的拒绝（认证名额满、解码预算不够）和进了控制面之后才忙（认证、登记时数据库忙）都是它——
 * 光看错误分不出是哪一处，所以重试与否由调用点用 {@link ConnectOptions.retryOnBusy} 明说。
 */
const busyRefusal = (error: unknown): boolean =>
	error instanceof ConnectError &&
	error.code === Code.Unavailable &&
	error.rawMessage === HANDSHAKE_BUSY_MESSAGE;

/** 连上网关、发出握手；被控制面以「暂时繁忙」拒绝时按 {@link HANDSHAKE_RETRY} 退避重试，其余错误原样抛出。 */
async function connectWithRetry(
	grpcUrl: string,
	handshake: (agent: FakeAgent) => void,
	options: { timeoutMs?: number; name?: string },
): Promise<FakeAgent> {
	for (let failed = 0; ; failed += 1) {
		try {
			return await FakeAgent.connectRaw(grpcUrl, handshake, options);
		} catch (error) {
			if (failed + 1 >= HANDSHAKE_RETRY.attempts || !busyRefusal(error)) throw error;
			// 真实等待（真实计时器）：perf 要真实时序，不用假时钟；没被拒时不走这里、也不多等。
			await new Promise<void>((resolve) => setTimeout(resolve, handshakeRetryWait(failed + 1)));
		}
	}
}

export class FakeAgent {
	/** 控制面推送的全部消息，含 {@link sync} 自己用的 Ack。 */
	#received: ServerMessage[] = [];
	#outbox = new Outbox<AgentMessage>();
	#abort = new AbortController();
	#waiters: Waiter[] = [];
	#consumed = new Set<number>();
	#closed: Promise<void>;
	#error: unknown;
	#ended = false;
	/** Hello 里带的凭据（Agent 凭据或共享令牌；旧方式的没有）。 */
	#token = "";

	/**
	 * 这台 Agent 发 HTTP 请求时带的请求头（上传产物、下载节点包归档）：和真实的 Agent 一样带 Hello 里的那个凭据。
	 * 没有凭据（`token: ""` 的旧方式）时是空的。
	 */
	get auth(): Record<string, string> {
		return this.#token === "" ? {} : { authorization: `Bearer ${this.#token}` };
	}

	private constructor(
		readonly name: string,
		client: Client<typeof AgentGateway>,
	) {
		const responses = client.session(this.#outbox, { signal: this.#abort.signal });
		this.#closed = (async () => {
			try {
				for await (const message of responses) {
					this.#received.push(message);
					this.#dispatch();
				}
			} catch (error) {
				this.#error = error;
			} finally {
				this.#ended = true;
				for (const w of this.#waiters.splice(0)) {
					w.reject(this.#error ?? new Error(`stream for agent ${name} ended`));
				}
			}
		})();
	}

	/**
	 * 连接网关，发送 Hello，等待 Welcome，再准备好环境（{@link ready}）后返回。
	 * `preparing: true` 时收到 Welcome 就返回，停在准备环境：控制面不给它派发，直到调用 {@link ready}。
	 *
	 * Hello 带上 Agent 时间和单调时钟读数，时钟与 `clock` 一致：不传时是这个控制面登记的时钟（{@link registerControlPlaneClock}），
	 * 没有登记的用系统时钟。之后 {@link FakeAgent.metrics} 的点自动带上与它的 Unix 秒对应的单调时钟读数，
	 * 所以点的控制面时间就是给出的 Unix 秒（{@link FakeAgent.monotonicAt}）。
	 */
	static async connect(
		grpcUrl: string,
		hello: HelloInit,
		options: ConnectOptions = {},
	): Promise<FakeAgent> {
		const now = (options.clock ?? controlPlaneClocks.get(grpcUrl) ?? SYSTEM_CLOCK).now().getTime();
		// 没写 token 时用 Agent 凭据连接（和真实的部署一样，#492）：向这个控制面按名字签发一个并缓存。
		// 要测「没有凭据」的旧方式，Hello 里写 `token: ""`。
		const issued =
			hello.token === undefined && hello.name !== undefined
				? await credentialFor(grpcUrl, hello.name)
				: undefined;
		const handshake = (agent: FakeAgent) =>
			agent.send({
				case: "hello",
				value: {
					agentVersion: DEFAULT_AGENT_VERSION,
					...agentClock(now, SYNCED_MONOTONIC_MS),
					...hello,
					// Hello 里写了 `token: undefined` 的也算没写：签发的凭据放在最后，不被它盖掉。
					...(issued === undefined ? {} : { token: issued }),
				},
			});
		// 只有调用点明确打开 {@link ConnectOptions.retryOnBusy} 才退避重试；默认一次握手，报错时机逐字不变。
		const connectOptions = { ...options, name: hello.name };
		const agent = options.retryOnBusy
			? await connectWithRetry(grpcUrl, handshake, connectOptions)
			: await FakeAgent.connectRaw(grpcUrl, handshake, connectOptions);
		agent.#token = issued ?? hello.token ?? "";
		// 开发包清单走新路径（#1215）：真实的 Agent 收到 Welcome 的 report_dev_packages 之后、第一次心跳之前
		// 单独发这一条，控制面没要求就不发。
		if (options.devPackages !== undefined && agent.welcome.reportDevPackages) {
			agent.send({ case: "devPackages", value: { packages: options.devPackages } });
		}
		// hello 里自己写了单调时钟读数时按它对应（Agent 时间可以另写，与控制面不一致）。
		agent.#monotonicShiftMs = Number(hello.monotonicMs ?? SYNCED_MONOTONIC_MS) - now;
		// 控制面让它继续的任务仍在它手上，之后的心跳照常上报。
		const continued = agent.dispositions;
		for (const t of hello.runningTasks ?? []) {
			const task = { taskId: t.taskId ?? "", attempt: t.attempt ?? 0 };
			if (continued[task.taskId] === "abandon") continue;
			agent.#held.set(keyOf(task), task);
			if (t.started) agent.#started.add(keyOf(task));
		}
		if (!options.preparing) await agent.ready();
		return agent;
	}

	/**
	 * 准备好环境：像真实 Agent 进入收发循环时那样立即发一次心跳（带上手上的任务），并等到控制面处理完它。
	 * 控制面把 Welcome 之后的第一次心跳当作 Agent 已准备好，从这时起才给它派发任务。
	 */
	ready(): Promise<void> {
		return this.heartbeat();
	}

	/** 单调时钟读数 − 控制面时间（毫秒）；只有用 `clock` 选项连接的才有。 */
	#monotonicShiftMs: number | undefined;

	/**
	 * 控制面时间为 `unixMs` 的时刻在这台 Agent 上的单调时钟读数（毫秒）。只有用 `clock` 选项连接的 Agent 才能用。
	 */
	monotonicAt(unixMs: number): bigint {
		if (this.#monotonicShiftMs === undefined) {
			throw new Error(`agent ${this.name}: 没有用 clock 选项连接，没有单调时钟读数`);
		}
		return BigInt(unixMs + this.#monotonicShiftMs);
	}

	/** 建立双向流后由 `handshake` 自行发送消息（例如不合规的首条消息），然后等待 Welcome。 */
	static async connectRaw(
		grpcUrl: string,
		handshake: (agent: FakeAgent) => void,
		options: { timeoutMs?: number; name?: string } = {},
	): Promise<FakeAgent> {
		const transport = createGrpcTransport({ baseUrl: grpcUrl });
		const agent = new FakeAgent(options.name ?? "raw", createClient(AgentGateway, transport));
		handshake(agent);
		try {
			await agent.next("welcome", options);
		} catch (error) {
			agent.#abort.abort();
			throw error;
		}
		return agent;
	}

	send(body: MessageInitShape<typeof AgentMessageSchema>["body"]): void {
		this.#outbox.push(create(AgentMessageSchema, { body }));
	}

	/** 等待下一条（尚未被 next 消费过的）指定类型的消息。 */
	next(kind?: ServerMessageCase, options: { timeoutMs?: number } = {}): Promise<ServerMessage> {
		const predicate = (m: ServerMessage) => kind === undefined || m.body.case === kind;
		return this.#nextMatching(
			predicate,
			`'${kind ?? "any"}' message`,
			options.timeoutMs ?? AGENT_WAIT_MS,
		);
	}

	#nextMatching(
		predicate: (m: ServerMessage) => boolean,
		what: string,
		timeoutMs: number,
	): Promise<ServerMessage> {
		return new Promise<ServerMessage>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#waiters = this.#waiters.filter((w) => w !== waiter);
				reject(new Error(`agent ${this.name}: no ${what} within ${timeoutMs}ms`));
			}, timeoutMs);
			const waiter: Waiter = {
				predicate,
				resolve: (m) => {
					clearTimeout(timer);
					resolve(m);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			};
			this.#waiters.push(waiter);
			this.#dispatch();
		});
	}

	/** 控制面推送的消息（按到达顺序，不含 {@link sync} 自己用的 Ack）。 */
	get received(): ServerMessage[] {
		return this.#received.filter(
			(m) => !(m.body.case === "ack" && m.body.value.taskId === SYNC_TASK_ID),
		);
	}

	/** 握手时收到的 Welcome（#15：含对 Hello.running_tasks 的处置）。 */
	get welcome(): Welcome {
		const message = this.received.find((m) => m.body.case === "welcome");
		if (!message) throw new Error(`agent ${this.name}: no welcome`);
		return message.body.value as Welcome;
	}

	/** Welcome 中对各任务的处置：task_id → "continue" | "abandon"。 */
	get dispositions(): Record<string, "continue" | "abandon"> {
		return Object.fromEntries(
			this.welcome.dispositions.map((d) => [
				d.taskId,
				d.action === TaskAction.ABANDON ? "abandon" : "continue",
			]),
		);
	}

	/**
	 * 发送心跳并等到控制面处理完它。心跳带上手上的任务（默认 {@link held}：派发给本 Agent、还没上报结果的），
	 * 控制面只为它们续约；连续两次心跳都没有上报的任务以 agent_lost 失败。
	 * `clock`（{@link agentClock}）是心跳带的 Agent 时间和单调时钟读数，不传时相当于旧版本 Agent。
	 */
	async heartbeat(tasks: TaskRef[] = this.held, clock?: AgentClockInit): Promise<void> {
		this.send({
			case: "heartbeat",
			value: {
				...clock,
				runningTasks: tasks.map((t) => ({
					taskId: t.taskId,
					attempt: t.attempt,
					started: this.#started.has(keyOf(t)),
				})),
			},
		});
		await this.sync();
	}

	/** 手上的任务：派发给本 Agent、还没上报结果的。 */
	get held(): TaskRef[] {
		return [...this.#held.values()];
	}

	#held = new Map<string, TaskRef>();
	#started = new Set<string>();

	/**
	 * 上报 TaskStarted（执行器已启动：任务从派发阶段进入 running），并等到控制面处理完它。
	 * `clock`（{@link agentClock}）是执行器启动时的 Agent 时间和单调时钟读数，不传时相当于旧版本 Agent。
	 */
	async started(task: TaskRef, clock?: AgentClockInit): Promise<void> {
		this.#started.add(keyOf(task));
		this.send({
			case: "started",
			value: { ...clock, taskId: task.taskId, attempt: task.attempt },
		});
		await this.sync();
	}

	/**
	 * 等到控制面处理完此前发出的全部消息：入站消息按顺序处理，
	 * 这里发一条不存在任务的结果（控制面忽略但仍回 Ack）并等它的 Ack。
	 */
	async sync(options: { timeoutMs?: number } = {}): Promise<void> {
		await this.report(
			{
				taskId: SYNC_TASK_ID,
				attempt: ++this.#syncs,
				status: TaskStatus.SUCCESS,
			},
			options,
		);
	}

	#syncs = 0;

	/**
	 * 等待下一个派发给本 Agent 的任务。默认像真实 Agent 一样立即上报 TaskStarted（任务进入 running）；
	 * `start: false` 时停在派发阶段（下载、安装中），之后可以自己调用 {@link started}。
	 * `clock` 是这条 TaskStarted 带的时钟读数。
	 */
	async nextAssign(
		options: { timeoutMs?: number; start?: boolean; clock?: AgentClockInit } = {},
	): Promise<AssignedTask> {
		const message = await this.next("assign", options);
		const assign = message.body.value as AssignTask;
		this.#held.set(keyOf(assign), { taskId: assign.taskId, attempt: assign.attempt });
		if (options.start ?? true) await this.started(assign, options.clock);
		// 输入的键递归地按字节序排好，和真实的 Agent 一样（agent/src/executor.rs 把输入解析成 serde_json::Value，对象是 BTreeMap）。
		const inputs = sortKeysDeep(JSON.parse(assign.inputsJson) as Record<string, unknown>);
		return { ...assign, inputs };
	}

	/** 断言在一段时间内没有收到新的任务派发。 */
	async expectNoAssign(withinMs = 200): Promise<void> {
		const assign = await this.nextAssign({ timeoutMs: withinMs }).catch(() => undefined);
		if (assign) {
			throw new Error(
				`agent ${this.name}: unexpected assign of ${assign.package}/${assign.node} (${assign.nodeId})`,
			);
		}
	}

	/** 等待下一条取消指令（#12）。 */
	async nextCancel(options: { timeoutMs?: number } = {}): Promise<CancelTask> {
		const message = await this.next("cancel", options);
		return message.body.value as CancelTask;
	}

	/** 断言在一段时间内没有收到新的取消指令。 */
	async expectNoCancel(withinMs = 200): Promise<void> {
		const cancel = await this.nextCancel({ timeoutMs: withinMs }).catch(() => undefined);
		if (cancel) {
			throw new Error(
				`agent ${this.name}: unexpected cancel of ${cancel.taskId} (force=${cancel.force})`,
			);
		}
	}

	/** 上报任务已被取消（收到 CancelTask 后终止），等待 Ack。`clock` 是任务结束时的时钟读数（下同）。 */
	cancelled(task: TaskRef, message = "任务已取消", clock?: AgentClockInit): Promise<Ack> {
		return this.report({
			...clock,
			taskId: task.taskId,
			attempt: task.attempt,
			status: TaskStatus.CANCELLED,
			error: { kind: ErrorKind.UNSPECIFIED, message },
		});
	}

	/** 上报任务成功，等待 Ack。 */
	succeed(
		task: TaskRef,
		outputs: Record<string, unknown> = {},
		clock?: AgentClockInit,
	): Promise<Ack> {
		return this.report({
			...clock,
			taskId: task.taskId,
			attempt: task.attempt,
			status: TaskStatus.SUCCESS,
			outputsJson: JSON.stringify(outputs),
		});
	}

	/** 上报任务失败，等待 Ack。`location` 是出错的位置（节点代码里的那一行），不给表示没有。 */
	fail(
		task: TaskRef,
		message = "boom",
		kind: ErrorKind = ErrorKind.NODE_ERROR,
		clock?: AgentClockInit,
		location = "",
	): Promise<Ack> {
		return this.report({
			...clock,
			taskId: task.taskId,
			attempt: task.attempt,
			status: TaskStatus.FAILED,
			error: { kind, message, location },
		});
	}

	/** 发送一批日志（#10）：每行 `[seq, text]` 或完整的 LogLine 字段；控制面不回 Ack。超过一条消息能放的行数时分成几条发。 */
	logs(task: TaskRef, lines: Array<[number, string] | LogLineInit>): void {
		const perMessage = limitOf("LogBatch.lines");
		for (let from = 0; from === 0 || from < lines.length; from += perMessage) {
			this.send({
				case: "logs",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					lines: lines.slice(from, from + perMessage).map((line) =>
						Array.isArray(line)
							? {
									seq: BigInt(line[0]),
									timeUnixMs: BigInt(Date.UTC(2026, 0, 1)),
									source: LogSource.STDOUT,
									level: LogLevel.INFO,
									text: line[1],
								}
							: line,
					),
				},
			});
		}
	}

	/** 上报任务进度（#10）；控制面不回 Ack。 */
	progress(task: TaskRef, current: number, total?: number, message = ""): void {
		this.send({
			case: "progress",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				current,
				total,
				message,
				timeUnixMs: BigInt(Date.UTC(2026, 0, 1, 0, 0, 1)),
			},
		});
	}

	/**
	 * 上报一批指标点（#29）：每个点 `[指标名, Unix 秒, 值]`（最小值、最大值与值相同）或完整的 MetricPoint 字段；
	 * `droppedPoints` 是 Agent 断线排队时丢弃的点数。控制面不回 Ack。
	 *
	 * 用 `clock` 选项连接的 Agent（{@link FakeAgent.connect}）：没有写 `monotonicMs` 的点自动带上与它的 Unix 秒
	 * 对应的读数，也就是 Agent 时间与控制面时间一致。要让两者不同，自己写 `monotonicMs`（{@link FakeAgent.monotonicAt}）。
	 */
	metrics(
		task: TaskRef,
		points: Array<[string, number, number] | MetricPointInit>,
		droppedPoints = 0,
	): void {
		const perMessage = limitOf("MetricBatch.points");
		for (let from = 0; from === 0 || from < points.length; from += perMessage) {
			this.send({
				case: "metrics",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					droppedPoints: BigInt(from === 0 ? droppedPoints : 0),
					points: points.slice(from, from + perMessage).map((p) => {
						const point: MetricPointInit = Array.isArray(p)
							? { name: p[0], timeUnixS: BigInt(p[1]), value: p[2], min: p[2], max: p[2] }
							: p;
						if (this.#monotonicShiftMs === undefined || point.monotonicMs !== undefined)
							return point;
						return {
							...point,
							monotonicMs: this.monotonicAt(Number(point.timeUnixS ?? 0n) * 1000),
						};
					}),
				},
			});
		}
	}

	/**
	 * 上报一份动作摘要（规格 #345；`action_summary` 事件，格式见 sdk/python/src/sfly/context.py）：Agent 把事件管道里
	 * 那一行原样放进 ActionSummary.event_json。没写的项取「没有记录过动作」的值；控制面不回 Ack。
	 * 摘要里的时刻用 {@link stamp} 写。
	 */
	actionSummary(task: TaskRef, summary: Partial<Omit<ActionSummaryEvent, "type">> = {}): void {
		const event: ActionSummaryEvent = {
			type: "action_summary",
			total: 0,
			marks: 0,
			reported: 0,
			capped_ts: null,
			capped_mono: null,
			names: [],
			running: [],
			recent: [],
			recent_failed: [],
			...summary,
		};
		this.send({
			case: "actionSummary",
			value: { taskId: task.taskId, attempt: task.attempt, eventJson: JSON.stringify(event) },
		});
	}

	/**
	 * 控制面时间为 `unixMs` 的时刻写进动作摘要和明细的样子：Agent 时间（与控制面一致）和这台 Agent 的单调时钟读数。
	 * 只有用 `clock` 选项连接的 Agent 才能用（{@link monotonicAt}）。
	 */
	stamp(unixMs: number): { ts: number; mono: number } {
		return { ts: unixMs, mono: Number(this.monotonicAt(unixMs)) };
	}

	/**
	 * 上报一批动作和标记的明细（规格 #345，ActionBatch）：事件用 {@link actionStart}、{@link actionEnd}、
	 * {@link actionMark} 写，按事件管道里的先后排列；超过一条消息能放的个数时分成几条发。控制面不回 Ack，要等它处理完用 {@link sync}。
	 */
	actions(task: TaskRef, events: ActionEventInit[]): void {
		const perMessage = limitOf("ActionBatch.events");
		for (let from = 0; from === 0 || from < events.length; from += perMessage) {
			this.send({
				case: "actions",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					events: events.slice(from, from + perMessage),
				},
			});
		}
	}

	/** 一个动作开始（`action_start`）；`late` 是超过每种名称的上限、因为失败才补发的开始。 */
	actionStart(
		id: number,
		name: string,
		at: ActionTime,
		init: ActionPlace & { late?: boolean } = {},
	): ActionEventInit {
		const { fields, late, ...place } = init;
		return {
			...this.#actionTime(at),
			kind: {
				case: "start",
				value: { id: BigInt(id), name, late, ...this.#place(place), fields: actionFields(fields) },
			},
		};
	}

	/** 一个动作结束（`action_end`）：结果、失败的原因，`fields` 是 note() 补充的字段。 */
	actionEnd(
		id: number,
		result: ActionResult,
		at: ActionTime,
		init: { reason?: string; fields?: Record<string, string> } = {},
	): ActionEventInit {
		return {
			...this.#actionTime(at),
			kind: {
				case: "end",
				value: {
					id: BigInt(id),
					result: PROTO_RESULTS[result],
					reason: init.reason,
					fields: actionFields(init.fields),
				},
			},
		};
	}

	/** 一个标记（`mark`）。 */
	actionMark(id: number, name: string, at: ActionTime, init: ActionPlace = {}): ActionEventInit {
		const { fields, ...place } = init;
		return {
			...this.#actionTime(at),
			kind: {
				case: "mark",
				value: { id: BigInt(id), name, ...this.#place(place), fields: actionFields(fields) },
			},
		};
	}

	#actionTime(at: ActionTime): Pick<ActionEventInit, "timeUnixMs" | "monotonicMs"> {
		const { ts, mono } = typeof at === "number" ? this.stamp(at) : at;
		return { timeUnixMs: BigInt(ts), monotonicMs: BigInt(mono) };
	}

	#place({ parent, depth }: Omit<ActionPlace, "fields">): { parent?: bigint; depth: number } {
		return {
			parent: parent === undefined ? undefined : BigInt(parent),
			depth: depth ?? (parent === undefined ? 0 : 1),
		};
	}

	/** 上报任意 TaskResult，等待对应的 Ack（task_id + attempt 相同）；`timeoutMs` 是等 Ack 的上限，默认 {@link AGENT_WAIT_MS}。 */
	async report(result: TaskResultInit, options: { timeoutMs?: number } = {}): Promise<Ack> {
		this.send({ case: "result", value: result });
		const ackFor = (m: ServerMessage) =>
			m.body.case === "ack" &&
			m.body.value.taskId === result.taskId &&
			m.body.value.attempt === result.attempt;
		const message = await this.#nextMatching(
			ackFor,
			`ack for ${result.taskId}`,
			options.timeoutMs ?? AGENT_WAIT_MS,
		);
		this.#held.delete(keyOf({ taskId: result.taskId ?? "", attempt: result.attempt ?? 0 }));
		return message.body.value as Ack;
	}

	/** 流是否已结束（被控制面关闭或断开）。 */
	get ended(): boolean {
		return this.#ended;
	}

	/** 正常关闭：结束请求流并等待响应流结束。 */
	async close(): Promise<void> {
		this.#outbox.end();
		await this.#closed;
	}

	/** 模拟断线：直接中断连接。 */
	async disconnect(): Promise<void> {
		this.#abort.abort();
		await this.#closed;
	}

	/** 按等待顺序给每个等待者分配第一条匹配且未被消费的消息；流结束时拒绝剩下的等待者。 */
	#dispatch(): void {
		const pending: Waiter[] = [];
		for (const waiter of this.#waiters) {
			let found = -1;
			for (let i = 0; i < this.#received.length; i++) {
				if (!this.#consumed.has(i) && waiter.predicate(this.#received[i] as ServerMessage)) {
					found = i;
					break;
				}
			}
			if (found >= 0) {
				this.#consumed.add(found);
				waiter.resolve(this.#received[found] as ServerMessage);
			} else if (this.#ended) {
				waiter.reject(this.#error ?? new Error("stream ended"));
			} else {
				pending.push(waiter);
			}
		}
		this.#waiters = pending;
	}
}
