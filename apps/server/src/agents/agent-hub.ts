import { toBinary } from "@bufbuild/protobuf";
import {
	type AgentUpdate,
	AgentUpdateState,
	type DevPackage,
	type HostSnapshot,
	InstallState,
	type InstallStatus,
	type ServerMessage,
	ServerMessageSchema,
} from "@sfly/proto";
import type {
	AgentEndpointView,
	ClockOffsetView,
	QueuedTaskView,
	RejectedAgentView,
	RunningTaskView,
} from "@sfly/schema";
import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { engineTransaction, isBusy } from "../db/engine-waits.js";
import {
	type AgentAuthKind,
	type AgentInfo,
	type AgentStatus,
	type AgentUpdateInfo,
	agentCredentials,
	agents,
	type CapabilityInfo,
	type ConnectionInfo,
	type DevPackageInfo,
	type InstalledPackage,
	type InstallProgress,
	ON_AGENT,
	tasks,
} from "../db/schema.js";
import { limitOf, quotaOf } from "../gateway/field-quota.js";
import { devMetadataWithDefaultCharts } from "../packages/default-charts.js";
import { DEFAULT_PROJECT, type ProjectId } from "../projects/project-id.js";
import type { AsyncQueue } from "../util/async-queue.js";
import type { Mutex } from "../util/mutex.js";
import { printInfo } from "../util/output.js";
import type { AgentAuth } from "./agent-auth.js";
import {
	type AgentClockReading,
	CLOCK_OFFSET_THRESHOLD_MS,
	ConnectionClock,
	clockOffsetView,
	measureClockOffset,
	type RecalibrationNote,
} from "./agent-clock.js";
import { agentEndpoint } from "./agent-endpoint.js";
import { type AgentRef, agentKey } from "./agent-ref.js";
import { loadAgentTasks, tasksInProject } from "./agent-tasks.js";
import {
	hostSnapshotView,
	hostStale,
	mergeHostSnapshot,
	type StoredHostSnapshot,
} from "./host-snapshot.js";
import {
	devPackageInfo,
	type InstallStatusTimers,
	InstallStatusWriter,
} from "./install-status-writer.js";
import { MIN_AGENT_VERSION } from "./min-agent-version.js";

export { devPackageInfo } from "./install-status-writer.js";

/** proto 的安装状态转成存储形式；没有对应的（未指定）不记。 */
const INSTALL_STATES: Partial<Record<InstallState, InstallProgress["state"]>> = {
	[InstallState.INSTALLING]: "installing",
	[InstallState.INSTALLED]: "installed",
	[InstallState.FAILED]: "failed",
};

/** proto 的更新状态转成存储形式；没有对应的不记。 */
const UPDATE_STATES: Partial<Record<AgentUpdateState, AgentUpdateInfo["state"]>> = {
	[AgentUpdateState.NONE]: "none",
	[AgentUpdateState.DOWNLOADING]: "downloading",
	[AgentUpdateState.WAITING_FOR_TASKS]: "waiting_for_tasks",
	[AgentUpdateState.REPLACING]: "replacing",
	[AgentUpdateState.FAILED]: "failed",
	[AgentUpdateState.MANUAL_UPGRADE_REQUIRED]: "manual_upgrade_required",
};

/** 每个 Agent 默认的并发槽位数（docs/SEMANTICS.md 默认值）。 */
export const DEFAULT_SLOTS = 4;

/** 内存里最多记几台版本太旧被拒绝的 Agent（{@link AgentHub.recordBelowMinimum}）。 */
const MAX_BELOW_MINIMUM = 1000;

/**
 * 连接的阶段（#219）：
 * - registered：已注册，还没推送 Welcome（#15：Welcome 带着对重连前任务的处置，之前不能向它派发或取消）；
 * - preparing：已推送 Welcome，Agent 在准备环境（since 是推送 Welcome 的控制面时间），可以发取消等指令，不派发；
 * - ready：Welcome 之后收到了第一次心跳，Agent 已准备好环境，开始派发。
 */
type ConnectionPhase =
	| { readonly name: "registered" }
	| { readonly name: "preparing"; readonly since: Date }
	| { readonly name: "ready" };

/** 一个已完成握手的 Agent 连接。 */
/** 这次连接不被允许：同名连接的顶掉规则，或者登记之前再看一遍时凭据已被吊销、用户或 Agent 已被停用。 */
export class AgentConnectionRefused extends Error {
	constructor(
		message: string,
		readonly code: "unauthenticated" | "permission_denied" = "permission_denied",
	) {
		super(message);
	}
}

/** 握手在登记完成之前失效了（流取消、握手超时）：没有发布新连接，同名的旧连接原样在线。 */
export class HandshakeNoLongerValid extends Error {
	constructor() {
		super("handshake no longer valid");
	}
}

/** agents 表里的这台 Agent。 */
const agentIs = ({ project, name }: AgentRef) =>
	and(eq(agents.projectId, project), eq(agents.name, name));

export class AgentConnection {
	constructor(
		readonly name: string,
		public info: ConnectionInfo,
		readonly outbox: AsyncQueue<ServerMessage>,
		/** 这次连接的「单调时钟读数 → 控制面时间」对应关系（ADR 0018）：日志、进度、指标、任务事件共用。 */
		readonly clock: ConnectionClock,
		/**
		 * 这条连接是怎么认的身份（#492）：带 Agent 凭据，还是「以旧方式连接」（共享令牌、没有凭据）。#494 的 HTTP 过渡规则、
		 * 同名连接的顶掉规则（{@link AgentHub.attach}）和凭据吊销时断开连接都看它。
		 */
		readonly auth: AgentAuth = { kind: "none" },
		/**
		 * 这条连接所在的项目：Agent 凭据的项目，以旧方式连接的是默认项目。**派发以它为准**（只派发这个项目的运行的任务），
		 * 不看库里登记记录的项目：两个项目的凭据可能同时连同一个还没登记的名字，连接表里活着的是哪一条要和登记一致
		 * （{@link AgentHub.attach} 在锁里核对），派发前再比较一次连接的项目。
		 */
		readonly project: ProjectId = DEFAULT_PROJECT,
	) {}

	/** 这条连接是哪台 Agent：项目 + 名字（#502）。 */
	get ref(): AgentRef {
		return { project: this.project, name: this.name };
	}

	/**
	 * Hello 里声明认识 `ServerMessage.telemetry_ack`（#1166）：只有这样的连接才收 TelemetryAck，Welcome 里也按它回填
	 * `telemetry_acks`。握手时按 Hello 填；A1 之前的所有 Agent 都是 false，对它们一个 ack 都不发。
	 */
	telemetryAcks = false;

	/** 这条连接用的 Agent 凭据（`agent_credentials.id`）；以旧方式连接的为 null。 */
	get credentialId(): string | null {
		return this.auth.kind === "agent" ? this.auth.credentialId : null;
	}

	#phase: ConnectionPhase = { name: "registered" };

	/** 已推送 Welcome：可以发取消等指令。 */
	get welcomed(): boolean {
		return this.#phase.name !== "registered";
	}

	/** Agent 已准备好环境：可以派发。 */
	get ready(): boolean {
		return this.#phase.name === "ready";
	}

	/** Agent 开始准备环境的控制面时间（推送 Welcome 的时刻）；还没推送 Welcome 或已准备好时为 undefined。 */
	get preparingSince(): Date | undefined {
		return this.#phase.name === "preparing" ? this.#phase.since : undefined;
	}

	/** 推送 Welcome（控制面时间 `at`），Agent 开始准备环境。 */
	welcome(message: ServerMessage, at: Date): SendOutcome {
		const outcome = this.send(message);
		if (outcome === "sent") this.#phase = { name: "preparing", since: at };
		return outcome;
	}

	/** Agent 发来心跳：Welcome 之后的第一次表示它已准备好环境。返回这次是否刚刚准备好。 */
	heartbeat(): boolean {
		if (this.#phase.name !== "preparing") return false;
		this.#phase = { name: "ready" };
		return true;
	}

	/**
	 * 推送一条消息。连接已关闭返回 "closed"；消息编码后超过 {@link MAX_SERVER_MESSAGE_BYTES} 时不入队，返回 "too_large"。
	 */
	send(message: ServerMessage): SendOutcome {
		if (this.outbox.ended) return "closed";
		if (toBinary(ServerMessageSchema, message).byteLength > MAX_SERVER_MESSAGE_BYTES)
			return "too_large";
		return this.outbox.push(message) ? "sent" : "closed";
	}

	/** 连接第一次被关闭时调用一次（控制面主动关闭、对端断开都经过 {@link close}）。 */
	onClosed: (() => void) | undefined;

	/** 结束出站流（控制面主动关闭连接）。 */
	close(): void {
		const first = !this.outbox.ended;
		this.outbox.end();
		if (!first) return;
		const notify = this.onClosed;
		this.onClosed = undefined;
		notify?.();
	}

	get closed(): boolean {
		return this.outbox.ended;
	}
}

/** {@link AgentConnection.send} 的结果。 */
export type SendOutcome = "sent" | "closed" | "too_large";

/** 还没上报过更新状态时的取值。 */
const NO_UPDATE: AgentUpdateInfo = { state: "none", remaining_tasks: 0, reason: "" };

export interface AgentView {
	name: string;
	status: AgentStatus;
	/** 注册信息（安装状态、开发版本、更新状态、能力与地址另有字段）。 */
	info: Omit<
		AgentInfo,
		"install" | "dev_packages" | "update" | "capabilities" | "peer" | "source_address"
	> & {
		installed_packages: InstalledPackage[];
	};
	last_seen_at: string;
	/** 在线 Agent 正在准备环境时，这次连接发出 Welcome 的控制面时间；已准备好或离线时为 null。 */
	preparing_since: string | null;
	/** 最近一次测得的时钟偏差；没有（最近一次连接的版本低于最低支持版本，#436）时为 null。 */
	clock_offset: ClockOffsetView | null;
	/** 最近一次收到的主机快照（#287）；还没有收到过时为 null。 */
	host: StoredHostSnapshot | null;
	/** 这份主机快照的控制面收到时间；没有快照时为 null。 */
	host_measured_at: string | null;
	/** 这份主机快照过期了（离收到它已经超过 3 个上报间隔）；没有快照时为 false。 */
	host_stale: boolean;
	/** Agent 共享 venv 中已安装的节点包（Agent 在 Hello 中上报）。 */
	installed_packages: { name: string; version: string }[];
	/** 最近一次上报的节点包安装状态；本次连接还没有安装过时为 null。 */
	install: InstallProgress | null;
	/** 以开发模式（sfly dev）加载在这个 Agent 上的节点包；画布据此提供 dev 版本。null 表示从没收到过上报（未知）。 */
	dev_packages: DevPackageInfo[] | null;
	/** 最近一次收到开发包上报的控制面时间；从没收到过时为 null。 */
	dev_packages_reported_at: string | null;
	/** 派发给这个 Agent、还没结束的任务（派发阶段和执行阶段），按派发顺序排列。 */
	running_tasks: RunningTaskView[];
	/** 在等这个 Agent 的任务（不在线、还在准备环境或没有空闲槽位），按排队顺序。 */
	queued_tasks: QueuedTaskView[];
	/** Agent 版本与控制面不一致（ADR 0014）：不给它派新任务。 */
	version_mismatch: boolean;
	/** 最近一次 Heartbeat 上报的更新状态。 */
	update: AgentUpdateInfo;
	/** 支持的 Agent 能力及版本（ADR 0019）。 */
	capabilities: CapabilityInfo[];
	/** 其它 Agent 连接这台 Agent 用的地址（ADR 0019）。 */
	endpoint: AgentEndpointView;
	/** 最近一次连接用的凭据（#492）；记下之前连接的为 null。 */
	auth_kind: AgentAuthKind | null;
	/** 停用这台 Agent 的时间（#492）；没有停用为 null。 */
	disabled_at: string | null;
}

const jsonText = (bytes: number) => 2 + 6 * bytes;
const JSON_NUMBER = 24;

export const CONNECTION_INFO_MAX_BYTES =
	1024 +
	jsonText(quotaOf("Hello.agent_version")) +
	jsonText(quotaOf("Hello.os")) +
	jsonText(quotaOf("Hello.arch")) +
	JSON_NUMBER +
	jsonText(quotaOf("InstallStatus.package")) +
	jsonText(quotaOf("InstallStatus.version")) +
	jsonText(quotaOf("InstallStatus.task_id")) +
	jsonText(32) +
	jsonText(quotaOf("AgentUpdate.reason")) +
	jsonText(32) +
	JSON_NUMBER +
	limitOf("Hello.capabilities") * (jsonText(quotaOf("Capability.name")) + JSON_NUMBER + 32) +
	JSON_NUMBER +
	jsonText(quotaOf("PeerEndpoint.public_address")) +
	jsonText(quotaOf("PeerEndpoint.listen_error")) +
	jsonText(quotaOf("PeerEndpoint.public_address"));

function connectionInfo(info: AgentInfo): ConnectionInfo {
	const {
		installed_packages: _installed,
		dev_packages: _dev,
		dev_packages_reported_at: _devAt,
		...rest
	} = info;
	return rest;
}

/**
 * 记录上现存的开发包清单和它的上报时刻（#1215）：新方案的 Hello 不带清单，重连时把这两个键从上一行接回来，
 * 让清单跨连接存活（ADR 0038）。缺的键不补——「缺键＝从未上报」就是未知，补 `[]` 会把它写成「已知没有」。
 */
async function keptDevPackages(
	tx: Tx,
	ref: AgentRef,
): Promise<Pick<AgentInfo, "dev_packages" | "dev_packages_reported_at"> | Record<string, never>> {
	// 只取这两个键：整份登记信息只在列表和详情里读（1188-R3，agent-field-reads.test.ts 盯着）。
	const [kept] = await tx
		.select({
			devPackages: sql<DevPackageInfo[] | null>`case when ${agents.info} ? 'dev_packages'
				then ${agents.info} -> 'dev_packages' else null end`,
			reportedAt: sql<string | null>`case when ${agents.info} ? 'dev_packages_reported_at'
				then ${agents.info} ->> 'dev_packages_reported_at' else null end`,
		})
		.from(agents)
		.where(agentIs(ref));
	if (kept === undefined) return {};
	return {
		...(kept.devPackages === null ? {} : { dev_packages: kept.devPackages }),
		...(kept.reportedAt === null ? {} : { dev_packages_reported_at: kept.reportedAt }),
	};
}

/**
 * Agent 注册表：按名称维护当前连接（同名重新连接时替换旧连接），
 * 并把注册信息、在线状态写入 agents 表。
 */
export class AgentHub {
	/**
	 * 每台 Agent（{@link agentKey}：项目 + 名字）的当前连接。表项只在对应的写库成功之后才删除或替换：写离线失败时，已关闭的连接留在表里，
	 * 表示还欠一次离线（下一次碰到这个名字的 detach、吊销、停用重试，同名新连接登记成功时替换它）。
	 * 在线的判断看 {@link connection}，它不认已关闭的。
	 */
	#connections = new Map<string, AgentConnection>();
	/**
	 * 版本低于最低支持版本、握手被拒绝的 Agent（{@link agentKey} → 最近一次）：只在内存里，Agent 页据此提示手动升级（#436）。
	 * 同一台连接成功（{@link attach}）时删掉。最多记 {@link MAX_BELOW_MINIMUM} 台，再多时删最早的：只有认证通过的连接会记进来。
	 */
	#belowMinimum = new Map<string, RejectedAgentView>();

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			mutex: Mutex;
			/** 控制面版本，即 Agent 的目标版本（ADR 0014）。 */
			version: string;
			/** 最低支持的 Agent 版本（#436）；默认 {@link MIN_AGENT_VERSION}，只有固定了版本号的测试（截图）改它。 */
			minAgentVersion?: string;
			installStatusTimers?: InstallStatusTimers;
			/** 待写的安装状态占用内存的总额：只有测试改它。 */
			installStatusBudgetBytes?: number;
			onError?: (what: string, error: unknown) => void;
		},
	) {
		this.#installs = new InstallStatusWriter<AgentConnection>({
			write: (conn, patch, install) => this.#writeInstall(conn, patch, install),
			// 新方案的连接（#1215，版本和控制面一致）改由 DevPackages 单独上报清单：安装状态里的清单是空的，
			// 照旧写会把「未知」写成「已知为空」。旧 Agent（版本不一致）仍然靠 InstallStatus 实时更新。
			devPackages: (conn) => conn.info.agent_version !== this.deps.version,
			...(deps.installStatusTimers === undefined ? {} : { timers: deps.installStatusTimers }),
			...(deps.installStatusBudgetBytes === undefined
				? {}
				: { budgetBytes: deps.installStatusBudgetBytes }),
			onError: (error) => deps.onError?.("安装状态没有写进数据库", error),
		});
	}

	readonly #installs: InstallStatusWriter<AgentConnection>;

	/** 待写的安装状态占用的内存和排队情况（测试用）。 */
	installStatusStats(): ReturnType<InstallStatusWriter<AgentConnection>["stats"]> {
		return this.#installs.stats();
	}

	/** 最低支持的 Agent 版本：更旧的握手时被拒绝（网关）。 */
	get minAgentVersion(): string {
		return this.deps.minAgentVersion ?? MIN_AGENT_VERSION;
	}

	/** 记下一次因为版本太旧被拒绝的握手（网关在认证之后、登记之前调用）。 */
	recordBelowMinimum(agent: AgentRef, version: string, message: string): void {
		const key = agentKey(agent);
		this.#belowMinimum.delete(key);
		this.#belowMinimum.set(key, {
			name: agent.name,
			agent_version: version,
			min_version: this.minAgentVersion,
			rejected_at: this.deps.clock.now().toISOString(),
			message,
		});
		if (this.#belowMinimum.size > MAX_BELOW_MINIMUM) {
			const oldest = this.#belowMinimum.keys().next().value;
			if (oldest !== undefined) this.#belowMinimum.delete(oldest);
		}
	}

	/** 这个项目里版本太旧、握手被拒绝的 Agent，按名称排序。 */
	belowMinimum(project: ProjectId): RejectedAgentView[] {
		return [...this.#belowMinimum.entries()]
			.filter(([key]) => key.startsWith(`${project}/`))
			.map(([, view]) => view)
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	/** 控制面版本，即 Agent 的目标版本。 */
	get version(): string {
		return this.deps.version;
	}

	/**
	 * Agent 版本与控制面不一致（高于或低于都算，ADR 0014）：照常接受连接、续约和结果，但不派新任务。
	 * 调度判断「能不能派给它」只看这里。
	 */
	versionMismatch(info: Pick<AgentInfo, "agent_version">): boolean {
		return info.agent_version !== this.deps.version;
	}

	/**
	 * 此刻还要过渡放行的 Agent（#494）：连接还开着的都算，不管推没推 Welcome。两种：
	 * - 以旧方式连接的（共享令牌、没有凭据）；
	 * - 版本和控制面不一致的（ADR 0014：不派新任务，只等手上的任务做完再自更新）。升级控制面之后，上一版的 Agent 即使用
	 *   Agent 凭据连接，下载归档也不带凭据，它手上的旧 SDK 不认识任务凭据（#719 之前），手上的任务要能照常做完。
	 */
	legacyConnected(): AgentRef[] {
		return [...this.#connections.values()]
			.filter(
				(conn) => !conn.closed && (conn.auth.kind !== "agent" || this.versionMismatch(conn.info)),
			)
			.map((conn) => conn.ref);
	}

	/** 已推送 Welcome 的全部连接（推送新的票据公钥用，#504）。 */
	welcomed(): AgentConnection[] {
		return [...this.#connections.values()].filter((conn) => !conn.closed && conn.welcomed);
	}

	/** 当前在线（已推送 Welcome，含准备环境中）的连接。 */
	connection(agent: AgentRef): AgentConnection | undefined {
		const conn = this.#live(agent);
		return conn?.welcomed ? conn : undefined;
	}

	/**
	 * 登记表里这台 Agent 现在的那条连接（还没关闭），不要求推过 Welcome。管理读取用它代替库里的登记资料（#1139）：
	 * 同名替换时 {@link attach} 先把新登记提交进库、再发布连接，这之间库比内存新，读取不能先看到新登记。
	 */
	#live(agent: AgentRef): AgentConnection | undefined {
		const conn = this.#connections.get(agentKey(agent));
		return conn && !conn.closed ? conn : undefined;
	}

	/** 在线 Agent 开始准备环境的控制面时间（这次连接推送 Welcome 的时刻）；已准备好或离线时为 undefined。 */
	preparingSince(agent: AgentRef): Date | undefined {
		return this.connection(agent)?.preparingSince;
	}

	/** 现在的控制面时间：网关在收到消息时取它，作为这条消息的收到时刻。 */
	now(): Date {
		return this.deps.clock.now();
	}

	/**
	 * 注册一个新连接：替换同名旧连接，记录为在线。`helloClock` 是 Hello 里的时钟读数，
	 * `receivedAt` 是收到 Hello 的控制面时间：据此建立这次连接的折算关系并测一次时钟偏差。Agent 按项目 + 名字认（#502）：第一次连上时登记在 `project` 里，之后重连只更新信息；
	 * 别的项目里同名的 Agent 是另一台，不受影响（不顶掉它的连接，也不改它的登记）。
	 */
	attach(
		project: ProjectId,
		name: string,
		info: AgentInfo,
		outbox: AsyncQueue<ServerMessage>,
		helloClock: AgentClockReading,
		receivedAt: Date = this.deps.clock.now(),
		auth: AgentAuth = { kind: "none" },
		/** 登记之前、在锁里再看一遍这次连接还有没有资格（认身份和登记之间凭据、用户、Agent 可能变了）；返回原因表示拒绝。 */
		verify?: (
			tx: Tx,
		) => Promise<{ code: "unauthenticated" | "permission_denied"; message: string } | undefined>,
		/**
		 * 这次握手还有效吗（没被取消、没超时，#724）。**同步**判断，在会动现有连接或在线状态的每一步之前看：写库之前、写库的事务里提交之前的最后一步。已经失效的握手不能发布登记，也不能替换、关闭同名的旧连接（失效在提交之前发现，事务回滚）；
		 * 提交的等待期间才失效的，登记已经合法完成，由调用方（网关）在拿到连接后按「登记好的连接马上断开」走 `detach`。
		 */
		stillValid: () => boolean = () => true,
	): Promise<AgentConnection> {
		return this.deps.mutex.run(async () => {
			const clock = new ConnectionClock(this.deps.clock, helloClock, receivedAt);
			const conn = new AgentConnection(name, connectionInfo(info), outbox, clock, auth, project);
			conn.onClosed = () => this.#installs.forget(conn);
			const old = this.#connections.get(agentKey(conn.ref));
			const now = this.deps.clock.now();
			// Hello 里带着开发包清单（#1215）：记下收到的时刻。清单本身就是这次上报的内容，没有清单的记录才算是未知。
			const stored =
				info.dev_packages === undefined
					? info
					: { ...info, dev_packages_reported_at: receivedAt.toISOString() };
			const offset = measureClockOffset(helloClock, receivedAt);
			const clockOffset = {
				clockOffsetMs: offset.offsetMs,
				clockOffsetMeasuredAt: offset.measuredAt,
			};
			// 再确认、登记记录的写入和「这次握手还有效吗」的检查在同一个事务里，检查是提交之前的最后一步：失效就抛错回滚，库里的身份和资料
			// （版本、端点、能力、认证方式、时钟）保持原样，管理页读不到没登记成功的连接。检查通过，提交出去的就是
			// 一个合法登记的连接：它马上发布（提交和发布之间没有别的检查，也没有第二次写库）；提交的等待期间才失效的，网关在
			// `attach` 返回后发现握手失效，走现有的下线路径（`detach`），和「登记好的连接马上断开」一样，不再把写之前的那一行写回去。
			await engineTransaction(this.deps.db, async (tx) => {
				const refusal = await verify?.(tx);
				if (refusal !== undefined) throw new AgentConnectionRefused(refusal.message, refusal.code);
				if (!stillValid()) throw new HandshakeNoLongerValid();
				// 同名的新连接顶掉旧连接（让断电、断网后重启的 Agent 马上连得上，旧连接要等传输层发现才结束）。例外：
				// 以旧方式连接（共享令牌、没有凭据）的，不能顶掉还活着的带 Agent 凭据的连接（ADR 0029「迁移与过渡」）。
				if (old && !old.closed && old.credentialId !== null && auth.kind !== "agent") {
					throw new AgentConnectionRefused(
						`Agent「${name}」已经带着 Agent 凭据连着：以旧方式连接（共享令牌或没有凭据）的不能顶掉它`,
					);
				}
				// 新方案（#1215）的 Hello 不带开发包清单：这次写入不能把它从记录上抹掉——清单跨连接存活（ADR 0038），
				// 断开不改它，重连也不该把它变回「未知」。只把这两个键从上一行接回来；别的键照旧以这次 Hello 为准
				// （不整份合并：已经删掉的字段会被留下来）。
				const row =
					stored.dev_packages !== undefined
						? stored
						: { ...stored, ...(await keptDevPackages(tx, { project, name })) };
				await tx
					.insert(agents)
					.values({
						name,
						projectId: project,
						info: row,
						status: "online",
						registeredAt: now,
						lastSeenAt: now,
						lastAuthKind: auth.kind,
						...clockOffset,
					})
					.onConflictDoUpdate({
						target: [agents.projectId, agents.name],
						set: {
							info: row,
							status: "online",
							lastSeenAt: now,
							lastAuthKind: auth.kind,
							...clockOffset,
						},
					});
				if (!stillValid()) throw new HandshakeNoLongerValid();
			});
			// 上线写进库之后才登记、顶掉旧连接：写库失败时表不变，旧表项（活着的或欠着离线的）原样留着。
			this.#connections.set(agentKey(conn.ref), conn);
			this.#belowMinimum.delete(agentKey(conn.ref));
			if (old) {
				old.close();
				this.#installs.forget(old);
			}
			return conn;
		});
	}

	/**
	 * Heartbeat 带来的时钟读数：更新保存的时钟偏差（偏差值和测量时刻），换算偏差超过阈值时重新估算这次连接的折算
	 * （{@link ConnectionClock.recalibrate}，#389），并在控制面的日志里写一行。旧连接的上报忽略。
	 */
	recordClock(conn: AgentConnection, reading: AgentClockReading, receivedAt: Date): Promise<void> {
		return this.deps.mutex.run(async () => {
			if (!this.#current(conn)) return;
			const note = conn.clock.recalibrate(reading.monotonicMs, receivedAt);
			if (note) printInfo(recalibrationLine(conn.name, note));
			const offset = measureClockOffset(reading, receivedAt);
			await engineTransaction(this.deps.db, (tx) =>
				tx
					.update(agents)
					.set({ clockOffsetMs: offset.offsetMs, clockOffsetMeasuredAt: offset.measuredAt })
					.where(agentIs(conn.ref)),
			);
		});
	}

	/**
	 * Agent 上报安装状态（InstallStatus）：更新安装进度和已安装的节点包列表。旧连接的上报忽略。
	 * 只改 Agent 的注册信息，不改变任何运行的状态，不经过引擎。
	 */
	async recordInstall(conn: AgentConnection, status: InstallStatus): Promise<void> {
		const state = INSTALL_STATES[status.state];
		if (!state || conn.closed || !this.#current(conn)) return;
		await this.#installs.submit(conn, status, state);
	}

	/**
	 * Agent 上报开发包清单（DevPackages，#1215）：整份替换存着的清单，并记下收到的时刻。
	 * 这份清单存在 Agent 记录上、跨连接存活：断开不改它（未知只表示从没收到过上报，`[]` 表示确实没有）。旧连接的上报忽略。
	 */
	async recordDevPackages(conn: AgentConnection, packages: readonly DevPackage[]): Promise<void> {
		const patch = JSON.stringify({
			dev_packages: packages.map(devPackageInfo),
			dev_packages_reported_at: this.deps.clock.now().toISOString(),
		});
		await this.deps.mutex.run(async () => {
			if (conn.closed || !this.#current(conn)) return;
			await this.#mergeInfo(conn, patch);
		});
	}

	#writeInstall(conn: AgentConnection, patch: string, install: InstallProgress): Promise<boolean> {
		return this.deps.mutex.run(async () => {
			if (conn.closed || !this.#current(conn)) return false;
			// 写进库之后才改内存里的信息：这次没写成（数据库繁忙）时，下一次上报照常再写。
			await this.#mergeInfo(conn, patch);
			conn.info = { ...conn.info, install };
			return true;
		});
	}

	#mergeInfo(conn: AgentConnection, patch: string) {
		return engineTransaction(this.deps.db, (tx) =>
			tx
				.update(agents)
				.set({ info: sql`${agents.info} || ${patch}::jsonb`, lastSeenAt: this.deps.clock.now() })
				.where(agentIs(conn.ref)),
		);
	}

	/** Agent 在 Heartbeat 中上报更新状态（ADR 0014）：只在变化时写库。旧连接的上报忽略。 */
	async recordUpdate(conn: AgentConnection, report: AgentUpdate): Promise<void> {
		const state = UPDATE_STATES[report.state];
		if (!state) return;
		const update: AgentUpdateInfo = {
			state,
			remaining_tasks: report.remainingTasks,
			reason: report.reason,
		};
		const patch = JSON.stringify({ update });
		await this.deps.mutex.run(async () => {
			if (!this.#current(conn)) return;
			const old = conn.info.update ?? NO_UPDATE;
			if (
				old.state === update.state &&
				old.remaining_tasks === update.remaining_tasks &&
				old.reason === update.reason
			)
				return;
			await this.#mergeInfo(conn, patch);
			conn.info = { ...conn.info, update };
		});
	}

	/**
	 * Agent 上报主机快照（#287）：保存最新一份，覆盖上一份；不保留历史，不改变任何运行的状态。
	 * 没采到每个任务的占用时（`tasks` 为空，proto3 分不出「没采到」和「一个都没有」）沿用上一份的那几个字段，
	 * 一次采集失败不会把上一份清掉；但只留控制面记着这台 Agent 还在跑的任务（`ON_AGENT`，与 AgentView 的
	 * `running_tasks` 同一个口径），所以任务全部结束之后条目随之消失，不会留下幽灵条目。这段判断和快照的读写
	 * 在同一个事务里，读到的是同一时刻的视图。旧连接的上报忽略。
	 */
	recordHostSnapshot(conn: AgentConnection, snapshot: HostSnapshot): Promise<void> {
		const next = hostSnapshotView(snapshot);
		return this.deps.mutex.run(async () => {
			if (conn.closed || !this.#current(conn)) return;
			const measuredAt = this.deps.clock.now();
			await engineTransaction(this.deps.db, async (tx) => {
				const [row] = await tx
					.select({ hostSnapshot: agents.hostSnapshot })
					.from(agents)
					.where(agentIs(conn.ref));
				const live = new Set(
					(
						await tx
							.select({ id: tasks.id })
							.from(tasks)
							.where(
								and(
									eq(tasks.projectId, conn.ref.project),
									eq(tasks.agentName, conn.ref.name),
									inArray(tasks.status, [...ON_AGENT]),
								),
							)
					).map((held) => held.id),
				);
				const merged = mergeHostSnapshot(row?.hostSnapshot ?? null, next, live);
				await tx
					.update(agents)
					.set({ hostSnapshot: merged, hostMeasuredAt: measuredAt })
					.where(agentIs(conn.ref));
			});
		});
	}

	/** 它还是这台 Agent 的当前连接（没有被同名新连接替换）。 */
	#current(conn: AgentConnection): boolean {
		return this.#connections.get(agentKey(conn.ref)) === conn;
	}

	/** 连接结束：如果它仍是这台 Agent 的当前连接，记录为离线。 */
	detach(conn: AgentConnection): Promise<void> {
		return this.deps.mutex.run(() => this.#drop(conn));
	}

	/**
	 * 断开并记为离线（调用方持有锁）：先关连接，写库成功才从表里删。写库失败照样抛出，已关闭的连接留在表里，
	 * 之后碰到这个名字的操作再走这里就是重试；它已经不是当前连接（被同名新连接替换）时什么也不写。
	 */
	async #drop(conn: AgentConnection): Promise<void> {
		conn.close();
		this.#installs.forget(conn);
		if (!this.#current(conn)) return;
		await engineTransaction(this.deps.db, (tx) => this.#dropIn(tx, conn));
		this.#forget(conn);
	}

	/** 把这台 Agent 在库里记为离线（只写库，不动连接和表）。 */
	#dropIn(tx: Tx, conn: AgentConnection) {
		return tx
			.update(agents)
			.set({ status: "offline", lastSeenAt: this.deps.clock.now() })
			.where(agentIs(conn.ref));
	}

	/** 离线已经写进库：从表里删掉这个连接（它已经被同名新连接替换时不动）。 */
	#forget(conn: AgentConnection): void {
		if (this.#current(conn)) this.#connections.delete(agentKey(conn.ref));
	}

	/** 这个项目里注册过的 Agent（不论是否在线）。 */
	async list(project: ProjectId): Promise<AgentView[]> {
		const rows = await this.deps.db
			.select()
			.from(agents)
			.where(eq(agents.projectId, project))
			.orderBy(asc(agents.name));
		return this.#views(project, rows);
	}

	/** 这个项目里按名字找一台 Agent；不存在或属于别的项目时返回 undefined（和不存在一样，不透露别的项目里有它）。 */
	async find(project: ProjectId, name: string): Promise<AgentView | undefined> {
		const rows = await this.deps.db
			.select()
			.from(agents)
			.where(and(eq(agents.projectId, project), eq(agents.name, name)));
		const [view] = await this.#views(project, rows);
		return view;
	}

	/** 这个项目里的 Agent 行加上它们的任务，转成接口返回的视图；只读这些 Agent（项目 + 名字）的任务。 */
	async #views(project: ProjectId, rows: (typeof agents.$inferSelect)[]): Promise<AgentView[]> {
		if (rows.length === 0) return [];
		const { running, queued } = await loadAgentTasks(
			this.deps.db,
			and(
				inArray(tasks.status, [...ON_AGENT, "queued"]),
				eq(tasks.projectId, project),
				inArray(
					tasks.agentName,
					rows.map((row) => row.name),
				),
			),
		);
		// 最近一次安装是为哪个任务装的：确认不了是读者项目里的任务时只给状态（和别的项目的任务只给个数一致）。
		// 不为任务装的（task_id 为空，例如 sfly dev）照常给。
		const ownInstalls = await tasksInProject(
			this.deps.db,
			project,
			rows.flatMap((row) => (row.info.install ? [row.info.install.task_id] : [])),
		);
		return rows.map((row) => {
			// 有活着的连接时，登记资料以它为准（#1139）：同名替换时库里已经提交了新连接的资料、内存还没换，管理读取不能先看到它。
			// 连接上不记的（安装状态、更新状态、已安装的节点包、dev 包、最近一次心跳的时间）照旧读库。
			const conn = this.#live({ project, name: row.name });
			const { install, update } = row.info;
			const { agent_version, os, arch, slots, capabilities, peer, source_address } =
				conn?.info ?? row.info;
			const info = { agent_version, os, arch, slots };
			// 早于 #5 注册的记录没有 installed_packages。
			const installed = row.info.installed_packages ?? [];
			return {
				name: row.name,
				status: row.status,
				info: { ...info, installed_packages: installed },
				last_seen_at: row.lastSeenAt.toISOString(),
				preparing_since: this.preparingSince({ project, name: row.name })?.toISOString() ?? null,
				clock_offset: clockOffsetView(row.clockOffsetMs, row.clockOffsetMeasuredAt),
				host: row.hostSnapshot ?? null,
				host_measured_at: row.hostMeasuredAt?.toISOString() ?? null,
				host_stale: hostStale(row.hostMeasuredAt, this.deps.clock.now()),
				installed_packages: installed,
				install:
					install && install.task_id !== "" && !ownInstalls.has(install.task_id)
						? { package: "", version: "", state: install.state, task_id: "" }
						: (install ?? null),
				dev_packages:
					row.info.dev_packages === undefined
						? null
						: row.info.dev_packages.map((p) => ({
								...p,
								metadata: devMetadataWithDefaultCharts(p.metadata),
							})),
				dev_packages_reported_at: row.info.dev_packages_reported_at ?? null,
				running_tasks: running.filter((t) => t.agent === row.name).map((t) => t.view),
				queued_tasks: queued.filter((t) => t.agent === row.name).map((t) => t.view),
				version_mismatch: this.versionMismatch(info),
				update: update ?? NO_UPDATE,
				capabilities: capabilities ?? [],
				endpoint: agentEndpoint({ peer, source_address }),
				auth_kind: conn?.auth.kind ?? row.lastAuthKind,
				disabled_at: row.disabledAt?.toISOString() ?? null,
			};
		});
	}

	/**
	 * 凭据被吊销（或所属用户被停用）：断开用它连着的 Agent 连接并记为离线，吊销的响应返回时 Agent 列表已经是离线
	 * （Agent 手上的任务走失联处理：租约到期后 `agent_lost`）。
	 * 在引擎的锁里做，和 {@link attach} 的再确认（`verify`）互斥：吊销的写库在先，所以要么新连接的再确认看到已吊销，
	 * 要么它已经登记、这里把它断开。
	 */
	closeByCredentials(credentialIds: readonly string[]): Promise<void> {
		return this.deps.mutex.run(async () => {
			const uses = (conn: AgentConnection) =>
				conn.credentialId !== null && credentialIds.includes(conn.credentialId);
			// 先全部关掉，再逐台记离线：一台写库失败不挡住别的连接断开。表里已关闭的（上次没记上）一并重试。
			const targets = [...this.#connections.values()].filter(uses);
			for (const conn of targets) conn.close();
			const errors: unknown[] = [];
			for (const conn of targets) {
				try {
					await this.#drop(conn);
				} catch (error) {
					// 数据库繁忙：连接已经断开，没记上的离线留在表里，之后碰到这个名字的操作补上；吊销本身照常成功。
					if (isBusy(error)) {
						printInfo("sfly: 吊销凭据后有 Agent 的离线记录没有写上：控制面繁忙，稍后补上");
						break;
					}
					errors.push(error);
				}
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1)
				throw new AggregateError(errors, `${errors.length} 台 Agent 记为离线失败`);
		});
	}

	/**
	 * 停用或恢复一台 Agent（ADR 0029「迁移与过渡」）：停用的立即断开连接、记为离线，不能连接、不参与派发；恢复清空时间。
	 * 返回：`not_found` 没有这台 Agent，`unchanged` 已经是这个状态，`ok` 改了。
	 */
	setDisabled(
		project: ProjectId,
		name: string,
		disabled: boolean,
	): Promise<"ok" | "unchanged" | "not_found"> {
		return this.deps.mutex.run(async () => {
			// 三条写在同一个事务里：要么全部生效，要么全部没有生效；连接提交之后才断开、才从表里删。
			// 表里有这台就断开、记离线；重复停用碰到上次没记上的（已关闭的表项）就是重试。
			const conn = this.#connections.get(agentKey({ project, name }));
			const result = await engineTransaction(this.deps.db, async (tx) => {
				const [row] = await tx
					.select({ disabledAt: agents.disabledAt })
					.from(agents)
					.where(and(eq(agents.name, name), eq(agents.projectId, project)));
				if (!row) return "not_found" as const;
				const unchanged = (row.disabledAt !== null) === disabled;
				if (!unchanged) {
					await tx
						.update(agents)
						.set({ disabledAt: disabled ? this.deps.clock.now() : null })
						.where(agentIs({ project, name }));
				}
				if (disabled && conn) await this.#dropIn(tx, conn);
				return unchanged ? ("unchanged" as const) : ("ok" as const);
			});
			if (result !== "not_found" && disabled && conn) {
				conn.close();
				this.#installs.forget(conn);
				this.#forget(conn);
			}
			return result;
		});
	}

	/**
	 * 注销一台 Agent（#777）：在一个事务里吊销它全部有效的 Agent 凭据、删掉登记行，提交后断开内存里的连接（不论当初用哪种方式认证），
	 * 名字立即释放给新登记的 Agent。历史记录不删：运行记录、事件只记名字；凭据只打吊销标记，保留前缀和哈希供审计、排障。
	 *
	 * 和 {@link attach}、{@link closeByCredentials} 串行在同一个锁里：注销的写库在前，带凭据的重连再确认时看到已吊销，
	 * 共享令牌的连接登记时看到没有这一行（可以重新登记——这是管理员明确的选择）；不带凭据的连接不能在一个空名字上
	 * 重新登记（`AgentAuthenticator.#standing`），已经在内存里的连接在这里断开。
	 * 同名替换（#1139）的语义不变：这里只处理这个项目 + 名字的一个 key。没有这台 Agent（已经注销、或从来不属于这个项目）返回 `not_found`。
	 */
	deregister(project: ProjectId, name: string): Promise<"deregistered" | "not_found"> {
		return this.deps.mutex.run(async () => {
			const key = agentKey({ project, name });
			const conn = this.#connections.get(key);
			const result = await engineTransaction(this.deps.db, async (tx) => {
				const [row] = await tx
					.select({ name: agents.name })
					.from(agents)
					.where(and(eq(agents.name, name), eq(agents.projectId, project)));
				if (!row) return "not_found" as const;
				// 只标记吊销：凭据的行留着，审计和排障还要看它；同一个事务里删登记行，所以不存在「行删了、凭据还能用」的窗口。
				await tx
					.update(agentCredentials)
					.set({ revokedAt: this.deps.clock.now() })
					.where(
						and(
							eq(agentCredentials.projectId, project),
							eq(agentCredentials.agentName, name),
							eq(agentCredentials.kind, "agent"),
							isNull(agentCredentials.revokedAt),
						),
					);
				await tx.delete(agents).where(agentIs({ project, name }));
				return "deregistered" as const;
			});
			if (result === "deregistered") {
				// 名字释放了：版本太旧被拒的缓存也一起丢掉，新登记的 Agent 按自己上报的版本重新判断。
				this.#belowMinimum.delete(key);
				if (conn) {
					conn.close();
					this.#installs.forget(conn);
					this.#forget(conn);
				}
			}
			return result;
		});
	}

	/** 控制面启动时：库里残留的在线状态来自上一个进程，一律改为离线，等 Agent 重新连接。 */
	async markAllOffline(): Promise<void> {
		await this.deps.db.update(agents).set({ status: "offline" }).where(eq(agents.status, "online"));
	}

	/** 控制面关闭时结束所有连接。 */
	closeAll(): void {
		for (const conn of this.#connections.values()) conn.close();
		this.#connections.clear();
		this.#installs.close();
	}
}

/** 重新估算换算时写的一行：这次心跳按原来的、按新的换算折算出的时间比控制面时间晚多少（负数是早）。 */
export function recalibrationLine(name: string, note: RecalibrationNote): string {
	const ms = (v: number) => `${v > 0 ? "+" : ""}${v} ms`;
	return `Agent「${name}」的时间换算偏差 ${ms(note.beforeMs)}，超过 ${CLOCK_OFFSET_THRESHOLD_MS} ms，已重新估算：按新的换算这次心跳的偏差 ${ms(note.afterMs)}（之后的点按新的换算，已经写下的点不改）`;
}
