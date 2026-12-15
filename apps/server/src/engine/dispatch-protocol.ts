import { create } from "@bufbuild/protobuf";
import { nameWithId, nodeNameWithId, shortId } from "@sfly/orchestration";
import {
	type AgentMessage,
	ErrorKind as ProtoErrorKind,
	TaskStatus as ProtoTaskStatus,
	ServerMessageSchema,
	TaskAction,
	type TaskResult,
} from "@sfly/proto";
import type { RunningTaskView, SlotHolderView } from "@sfly/schema";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { ClockOffset } from "../agents/agent-clock.js";
import type { AgentEnvironmentFor } from "../agents/agent-environment.js";
import type { AgentConnection, AgentHub } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import { loadAgentTasks } from "../agents/agent-tasks.js";
import { connectionBlock, freeSlots } from "../agents/dispatch-gate.js";
import { HOST_SNAPSHOT_INTERVAL_MS } from "../agents/host-snapshot.js";
import type { PeerWelcomeFor } from "../agents/peer-welcome.js";
import { slotHolders, type VersionDocuments } from "../agents/slot-holders.js";
import { buildWelcome, dispositionsFor, fitWelcome } from "../agents/welcome.js";
import type { Clock } from "../clock.js";
import { isConnectionError } from "../db/connection-error.js";
import type { Db, Tx } from "../db/database.js";
import {
	ENGINE_LOCK_TIMEOUT_MS,
	engineTransaction,
	isBorrowTimeout,
	isContention,
	isStatementTimeout,
} from "../db/engine-waits.js";
import { agents, chainInstances, type ErrorKind, ON_AGENT, runs, tasks } from "../db/schema.js";
import { type RunningTaskRef, runningTaskRef } from "../gateway/agent-gateway.js";
import type { ProjectId } from "../projects/project-id.js";
import { accepting, REPORT_RULES, rejectionOf, reportTask } from "../reports/report-admission.js";
import type { Mutex } from "../util/mutex.js";
import { isUuid } from "../util/uuid.js";
import { sendAck } from "./ack.js";
import type { AssignContentOf } from "./assign-content.js";
import type { DispatchHooks } from "./dispatch-hooks.js";
import { DEFAULT_DISPATCH_LIMITS, runInputLimitOf, runOutputLimitOf } from "./dispatch-limits.js";
import { QueueDispatcher } from "./dispatch-queue.js";
import { failForeignAgentTasks } from "./foreign-agent-tasks.js";
import { sendNack } from "./nack.js";
import type { Releases } from "./released.js";
import { failRemovedWaits } from "./removed-nodes.js";
import { classifyResultError } from "./result-rejection.js";
import {
	endTaskWithOutputs,
	quotaOf,
	type RunQuota,
	runOutputQuotaMessage,
} from "./run-input-quota.js";
import {
	anyTask,
	type CancelOrder,
	type ChainDriver,
	cancelledFor,
	forced,
	type Step,
	stoppedFor,
	type TaskRow,
	taskAgent,
	tasksOf,
} from "./step.js";
import { platformTimeoutHint } from "./timeout-hint.js";
import type { WriteMasking } from "./write-masking.js";

/**
 * 租约与恢复（#15，docs/SEMANTICS.md §3.3）：
 * - 派发给 Agent 的任务（dispatched / running）有租约，Agent 的心跳只为它上报的手上任务续约；
 *   租约过期、或连续两次心跳都没有上报的任务以 agent_lost 失败；
 * - 排队超过 queue_timeout 的任务以 env_error 失败；
 * - 控制面重启时给租约和排队超时留出 Agent 重连的时间。
 * 都在引擎的互斥锁下执行（调用方负责），是否到期只看注入的时钟。
 */

/** 运行中任务的默认租约：30 秒；Agent 按它的三分之一（10 秒）发送心跳（#15）。 */
const DEFAULT_LEASE_MS = 30_000;

/**
 * 控制面启动时：运行、链实例和任务的状态都在 PG 里，不需要重放；
 * 只是停机期间 Agent 无法心跳、也无法被派发，所以把已经（或即将）到期的租约和排队超时
 * 顺延到 grace（至少一个租约之后），给 Agent 重新连接、在 Hello 里上报手上任务的时间。
 */
async function extendForRecovery(db: Db, grace: Date): Promise<void> {
	await db.transaction(async (tx) => {
		await tx
			.update(tasks)
			.set({ leaseExpiresAt: grace })
			.where(
				and(
					inArray(tasks.status, ON_AGENT),
					isNotNull(tasks.agentName),
					or(isNull(tasks.leaseExpiresAt), lt(tasks.leaseExpiresAt, grace)),
				),
			);
		await tx
			.update(tasks)
			.set({ queueExpiresAt: grace })
			.where(and(eq(tasks.status, "queued"), lt(tasks.queueExpiresAt, grace)));
	});
}

/**
 * 读不到数据库的那一段过后（{@link DispatchProtocol.expireTasks} 里的 `#reachableAt`）：断连期间判不了到期，
 * 恢复后不能按断连前的时刻清算——那会把断连期间到期的租约整批判成失联（#646）。把此刻已经到期的租约和排队超时
 * 往后推 `ms` 毫秒；到期时刻还在将来的不动。`ms` 由调用方按读不到的那一段算，上限一个租约的两倍。
 */
async function shiftExpiredDeadlines(db: Db, now: Date, ms: number): Promise<void> {
	if (ms <= 0) return;
	await engineTransaction(db, async (tx) => {
		await tx
			.update(tasks)
			.set({ leaseExpiresAt: sql`${tasks.leaseExpiresAt} + ${ms} * interval '1 millisecond'` })
			.where(
				and(
					inArray(tasks.status, ON_AGENT),
					isNotNull(tasks.agentName),
					lte(tasks.leaseExpiresAt, now),
				),
			);
		await tx
			.update(tasks)
			.set({ queueExpiresAt: sql`${tasks.queueExpiresAt} + ${ms} * interval '1 millisecond'` })
			.where(and(eq(tasks.status, "queued"), lte(tasks.queueExpiresAt, now)));
	});
}

/** 每个 Agent（项目 + 名字）上一次心跳没有上报的任务（`task_id:attempt`）；只在内存里，重连时清空。 */
class MissedHeartbeats {
	#missed = new Map<string, Set<string>>();

	/** 这次没有上报的任务里，上一次也没有上报的那些（不改记录）。 */
	repeated(agent: AgentRef, missing: string[]): Set<string> {
		const before = this.#missed.get(agentKey(agent)) ?? new Set();
		return new Set(missing.filter((key) => before.has(key)));
	}

	/** 记下这次没有上报的任务。 */
	record(agent: AgentRef, missing: string[]): void {
		this.#missed.set(agentKey(agent), new Set(missing));
	}

	reset(agent: AgentRef): void {
		this.#missed.delete(agentKey(agent));
	}
}

const keyOf = (t: { id?: string; taskId?: string; attempt: number }) =>
	`${t.id ?? t.taskId}:${t.attempt}`;

/**
 * 按 Agent 上报的手上任务（Hello / Heartbeat 的 running_tasks）处置控制面认为派发给它的任务 mine：
 * 上报了的续约到 lease；没上报的以 agent_lost 失败——Hello 立即失败；心跳给 suspects 时，
 * 连续两次心跳都没上报才失败（第一次可能是心跳与派发消息在路上交错）。
 */
async function renewHeld(
	driver: ChainDriver,
	step: Step,
	agent: AgentRef,
	mine: TaskRow[],
	held: RunningTaskRef[],
	options: { lease: Date; missing: string; suspects?: MissedHeartbeats },
): Promise<void> {
	const reported = new Set(held.map(keyOf));
	const kept = mine.filter((t) => reported.has(keyOf(t)));
	if (kept.length > 0) {
		await step.tx
			.update(tasks)
			.set({ leaseExpiresAt: options.lease })
			.where(
				inArray(
					tasks.id,
					kept.map((t) => t.id),
				),
			);
	}
	const missing = mine.filter((t) => !reported.has(keyOf(t)));
	const missingKeys = missing.map(keyOf);
	const { suspects } = options;
	const lost = suspects ? suspects.repeated(agent, missingKeys) : new Set(missingKeys);
	if (suspects) step.afterCommit.push(() => suspects.record(agent, missingKeys));
	for (const task of missing) {
		if (lost.has(keyOf(task))) await agentLost(driver, step, task, options.missing);
	}
}

/**
 * 周期扫描（control-plane.ts）：租约过期的运行中任务以 agent_lost 失败（按重试配置派回同一个 Agent），
 * 排队超时的任务以 env_error 失败（不重试）。返回失败的任务数。
 *
 * Agent 重连之后在准备环境（已推送 Welcome、还没收到之后的第一次心跳）时，它手上的任务不过期（#1020）：Hello 里上报了、
 * 控制面让它继续的尝试还在 Agent 上执行，只是准备环境期间不发心跳；准备多久（下载新的 SDK、镜像慢）不受心跳时序的约束。
 * 第一次心跳照常续约（{@link renewHeld}），准备期间断开的连接不再算准备中，到期的照常判丢。
 */
async function expireTasks(
	driver: ChainDriver,
	db: Db,
	now: Date,
	hub: QueueTimeoutHub,
): Promise<number> {
	const expired = (n: Date) =>
		or(
			and(inArray(tasks.status, ON_AGENT), lte(tasks.leaseExpiresAt, n)),
			and(eq(tasks.status, "queued"), lte(tasks.queueExpiresAt, n)),
		);
	if (!(await anyTask(db, expired(now)))) return 0;
	return driver.event(async (step) => {
		const due = await step.tx
			.select()
			.from(tasks)
			.where(expired(step.now))
			.orderBy(asc(tasks.seq))
			.for("update");
		let failed = 0;
		const reasons = new QueueTimeoutReasons();
		for (const task of due) {
			if (task.status === "queued") await queueTimedOut(driver, step, task, hub, reasons);
			else if (preparing(hub, task)) continue;
			else {
				await agentLost(driver, step, task, "任务租约已过期");
				// 占着槽位的任务变了：之前记下的占用情况作废。
				reasons.clear();
			}
			failed++;
		}
		return failed;
	});
}

/** 任务的 Agent 此刻在准备环境：已推送 Welcome 的连接（`AgentHub.connection`）还没收到之后的第一次心跳（#219）。 */
function preparing(hub: QueueTimeoutHub, task: TaskRow): boolean {
	const agent = taskAgent(task);
	const conn = agent && hub.connection(agent);
	return conn !== undefined && !conn.ready;
}

/**
 * 任务所在的 Agent 失联：agent_lost，按重试配置派回同一个 Agent。
 * Agent 可能其实还连着（租约在连接正常时过期、派发消息晚到），这次尝试仍在它上面执行：同时强制取消它，
 * 提交后先于下一次尝试的派发发出（#215）。连接已断开或还没推送 Welcome 时不发，重连时由 Welcome 的 ABANDON 停掉。
 */
async function agentLost(
	driver: ChainDriver,
	step: Step,
	task: TaskRow,
	reason: string,
): Promise<void> {
	const agent = taskAgent(task);
	if (agent) {
		// 槽位释放了：Agent 在线时可以派发它的其他排队任务。
		step.touchedAgents.add(agent);
		step.cancels.push({
			agent,
			taskId: task.id,
			attempt: task.attempt,
			force: true,
		});
	}
	await driver.failTask(step, task, "agent_lost", `Agent ${task.agentName} 失联：${reason}`);
}

/** 判断排队超时的原因、租约过期时 Agent 在不在准备环境要用到的连接状态：Agent 注册表（`AgentHub`）的一部分。 */
interface QueueTimeoutHub {
	connection(agent: AgentRef): Pick<AgentConnection, "ready" | "info"> | undefined;
	versionMismatch(info: { agent_version: string }): boolean;
}

/** 排队超时：env_error，不重试（docs/SEMANTICS.md §3.3）；报错写明 Agent 没接的原因（{@link queueTimeoutReason}）。 */
async function queueTimedOut(
	driver: ChainDriver,
	step: Step,
	task: TaskRow,
	hub: QueueTimeoutHub,
	reasons?: QueueTimeoutReasons,
): Promise<void> {
	const seconds = Math.round(
		((task.queueExpiresAt?.getTime() ?? 0) - task.queuedAt.getTime()) / 1000,
	);
	await driver.failTask(
		step,
		task,
		"env_error",
		`排队超过 ${seconds} 秒仍未派发：Agent ${task.agentName} ${await queueTimeoutReason(step.tx, hub, task, reasons)}`,
	);
}

/**
 * 排队超时那一刻任务的 Agent 为什么没接（#475）。和派发用同一段闸门（`agents/dispatch-gate.ts`），顺序也一样：
 * 不在线；在线、还在准备环境（Welcome 之后、第一次心跳之前，#219）；版本和控制面不一致；槽位都被占着，这时写出槽位数和
 * 占着槽位的是哪些运行的哪些节点（含别的运行的，`slotHolders`）。都满足的情况只在槽位刚空出来、还没派发时碰到（派发时发现它
 * 已经过了排队超时）：同样写出槽位数和现在占着的。
 */
async function queueTimeoutReason(
	tx: Tx,
	hub: QueueTimeoutHub,
	task: TaskRow,
	reasons?: QueueTimeoutReasons,
): Promise<string> {
	const agent = taskAgent(task);
	const conn = agent && hub.connection(agent);
	const block = connectionBlock(conn, conn ? hub.versionMismatch(conn.info) : false);
	if (block === "offline" || !agent || !conn) return "不在线";
	if (block === "preparing") return "一直在准备环境";
	if (block === "version_mismatch")
		return "的版本和控制面不一致，不派新任务（等它更新之后重新连上）";
	const { slots } = conn.info;
	const remembered = reasons?.get(agent, slots);
	if (remembered !== undefined) return remembered;
	const { holders, occupied } = await slotHolders(tx, agent, reasons?.versions);
	const listed = holders.map(holderLabel).join("、");
	const text =
		freeSlots(slots, occupied) === 0
			? `的 ${slots} 个槽位都被占着：${listed}`
			: `的 ${slots} 个槽位一直被占着，空出来时任务已经排队超时（现在占着 ${occupied} 个${occupied > 0 ? `：${listed}` : ""}）`;
	reasons?.set(agent, slots, text);
	return text;
}

/**
 * 一次周期扫描里，同一台 Agent 的多个排队超时任务写的是同一段话：记下每台 Agent 的这段话（槽位数不变时），以及读过的场景版本文档。
 * 扫描里有任务因为 Agent 失联而失败（占着槽位的任务变了）之后要 {@link clear}。
 */
class QueueTimeoutReasons {
	readonly #texts = new Map<string, { slots: number; text: string }>();
	/** 场景版本的文档（版本一旦写下就不再变）：`slotHolders` 读过的不再读。 */
	readonly versions: VersionDocuments = new Map();

	get(agent: AgentRef, slots: number): string | undefined {
		const found = this.#texts.get(agentKey(agent));
		return found?.slots === slots ? found.text : undefined;
	}

	set(agent: AgentRef, slots: number, text: string): void {
		this.#texts.set(agentKey(agent), { slots, text });
	}

	clear(): void {
		this.#texts.clear();
	}
}

/** 占着槽位的任务：「订单压测（运行 5e2d1c7a）的子流程 监控 里的节点 采样（sample）」。写明是哪次运行：同一个场景触发两次互相抢槽位时分得开。 */
const holderLabel = (holder: SlotHolderView): string =>
	`${holder.orchestration_name}（运行 ${shortId(holder.run_id)}）的${holder.chain_name === null ? "" : `子流程 ${holder.chain_name} 里的`}节点 ${nameWithId(holder.node_id, holder.display_name)}`;

export type UpdateNowOutcome =
	| { ok: true; terminated: RunningTaskView[] }
	| { ok: false; status: 404 | 409; code: string; message: string };

const ERROR_KINDS: Record<ProtoErrorKind, ErrorKind> = {
	[ProtoErrorKind.UNSPECIFIED]: "node_error",
	[ProtoErrorKind.NODE_ERROR]: "node_error",
	[ProtoErrorKind.TIMEOUT]: "timeout",
	[ProtoErrorKind.AGENT_LOST]: "agent_lost",
	[ProtoErrorKind.ENV_ERROR]: "env_error",
	[ProtoErrorKind.CONFIG_ERROR]: "config_error",
};

/**
 * 错误最里层原因的说明。查询出错时外层（drizzle）的说明带着整条 SQL 和参数（可能是 1 MB 的输出），
 * 最里层才是数据库给的原因。
 */
function rootMessage(error: unknown): string {
	let cause = error;
	while (cause instanceof Error && cause.cause !== undefined) cause = cause.cause;
	return cause instanceof Error ? cause.message : String(cause);
}

/** 派发协议要用的依赖（Engine 的依赖里和它有关的这些）。 */
export interface DispatchDeps {
	db: Db;
	clock: Clock;
	mutex: Mutex;
	hub: AgentHub;
	/** 派发内容：这次尝试派什么（src/engine/assign-content.ts）。 */
	assignContent: AssignContentOf;
	/** 运行中任务的租约（毫秒），默认 {@link DEFAULT_LEASE_MS}。 */
	leaseMs?: number;
	/** Welcome 里和调度无关的部分：目标版本、SDK wheel、镜像、Agent 二进制（src/agents/agent-environment.ts）。 */
	agentEnvironment: AgentEnvironmentFor;
	/** Welcome 里校验能力端口票据要的：Agent 的项目、公钥、控制面时间（#504，src/agents/peer-welcome.ts）。 */
	peerWelcome: PeerWelcomeFor;
	/** Welcome 的大小上限；测试里换成很小的值。 */
	welcomeMaxBytes?: number;
	/** 没有回 Ack 或 Nack 时调用（写一行日志用；调用方按 Agent 限频）。 */
	onAckSkipped?: (event: { agent: string; bytes: number }) => void;
	/** 回了一条 Nack、丢下一条结果时调用（写一行日志用；调用方按 Agent 限频）。 */
	onNack?: (event: { agent: string; taskId: string; attempt: number; reason: string }) => void;
	/** 写入时打码（write-masking.ts）。 */
	masking: WriteMasking;
	/** 尝试离开 Agent 之手、删除运行的加密副本（released.ts）。 */
	releases: Releases;
	/** 运行的链接（控制台里的运行页），派发时版本冲突的说明里用（version-conflict.ts）。 */
	runLink: (project: string, runId: string) => string;
	/** 写一行日志（派发里的异常情形：后续事件出错、处理过的任务仍在排队、消息大小数得不一致）。 */
	log?: (message: string) => void;
	/** 测试用的注入口，默认不设（dispatch-hooks.ts）。 */
	hooks?: DispatchHooks;
	/** 运行节点输入总量的上限（字节）。 */
	runInputLimitBytes?: number;
	/** 运行节点结果记账的上限。 */
	runOutputLimitBytes?: number;
}

/** 任务派发协议的各个事件（见文件开头）。 */
export class DispatchProtocol {
	/** 上一次心跳没有上报的任务（{@link renewHeld}）。 */
	readonly #heartbeats = new MissedHeartbeats();
	/**
	 * 拒收（Nack）之后还没记成离手的尝试（#1231）：Nack 的那一刻数据库正写不进去，先记在这里，下一次心跳的事务里再记
	 * （{@link Releases#nacked}）。按 Agent 分，重新连上之后同样适用；心跳成功了才从清单里拿掉。
	 */
	readonly #nacked = new Map<string, { taskId: string; attempt: number }[]>();
	/**
	 * 周期扫描在这个时刻之前不做事（上一轮碰到数据库繁忙：争用、语句超时，之后隔一段再来）。借不到连接不算繁忙，
	 * 不推这个时刻（#1332）。
	 */
	#idleUntil = 0;
	/**
	 * 最后一次确认数据库读得到的时刻（#646、#1320）：读不到的那一段按「从这里到重新读得到」算，顺延租约。
	 * 记「读得到」而不记「第一次读不到」：一轮可能在时钟推进之前就开始、推进之后才因断连失败，它记下的「开始时刻」
	 * 已经过时（#1320，CI 上就因此把 20 秒的断连算成了 45 秒）。按「读得到」算只会多算一趟扫描的工夫，方向安全。
	 * 「数据库繁忙」（争用、语句超时）不算读不到——库是读得到的，到期判定本身没问题。
	 */
	#reachableAt: number;
	/** 断过、还没按这一段顺延（{@link #shiftAfterOutage}）：顺延做成了才清掉，正常运行时不顺延。 */
	#outage = false;
	/** 排队任务的派发（dispatch-queue.ts）。 */
	readonly #rounds: QueueDispatcher;
	/** 运行的节点输入、结果记账（run-input-quota.ts）。 */
	readonly #quota: RunQuota;

	constructor(
		private readonly deps: DispatchDeps,
		private readonly chain: ChainDriver,
	) {
		const hooks = deps.hooks ?? {};
		this.#reachableAt = deps.clock.now().getTime();
		const limits = {
			...DEFAULT_DISPATCH_LIMITS,
			runInputBytes: runInputLimitOf(deps.runInputLimitBytes, undefined),
			runOutputBytes: runOutputLimitOf(deps.runOutputLimitBytes, undefined),
			...hooks.limits,
		};
		this.#quota = quotaOf(limits, hooks);
		this.#rounds = new QueueDispatcher({
			db: deps.db,
			clock: deps.clock,
			hub: deps.hub,
			chain,
			limits,
			hooks,
			log: deps.log ?? (() => {}),
			timedOut: (step, task) => queueTimedOut(chain, step, task, deps.hub),
			prepare: {
				chain,
				assignContent: deps.assignContent,
				masking: deps.masking,
				runLink: deps.runLink,
				leaseFrom: (now) => this.#leaseFrom(now),
				limits,
				hooks,
				onSizeMismatch: (event) => this.#rounds.logSizeMismatch(event),
			},
		});
	}

	get leaseMs(): number {
		return this.deps.leaseMs ?? DEFAULT_LEASE_MS;
	}

	#leaseFrom(now: Date): Date {
		return new Date(now.getTime() + this.leaseMs);
	}

	/**
	 * Agent 握手完成（#15）：逐个处置它在 Hello 中上报的任务——控制面仍在等这次尝试（running 且派给它）就继续并续约，
	 * 否则放弃；控制面认为在它上面运行、但 Hello 里没有的任务立即以 agent_lost 失败。
	 * 然后推送 Welcome、重发取消指令。Agent 接着准备环境，准备好（Welcome 之后的第一次心跳）才派发排队中的任务（#219）。
	 */
	onOnline(conn: AgentConnection, held: RunningTaskRef[]): Promise<void> {
		return this.deps.mutex.run(async () => {
			const dispositions = await this.chain.step(async (step) => {
				const running = await step.tx
					.select()
					.from(tasks)
					.where(and(tasksOf(conn.ref), inArray(tasks.status, ON_AGENT)))
					.orderBy(asc(tasks.seq))
					.for("update");
				const kept = (t: RunningTaskRef) =>
					running.some((r) => r.id === t.taskId && r.attempt === t.attempt);
				const out = dispositionsFor(held, kept);
				step.afterCommit.push(() => this.#heartbeats.reset(conn.ref));
				await renewHeld(this.chain, step, conn.ref, running, held, {
					lease: this.#leaseFrom(step.now),
					missing: "重新连接时没有上报这个任务",
				});
				await this.deps.releases.hello(
					step,
					conn.ref,
					held,
					out.filter((d) => d.action === TaskAction.ABANDON),
				);
				// TaskStarted 可能随断开的连接丢失：Hello 里标记已启动的任务补记为 running。
				for (const t of held) if (t.started) await this.#started(step, conn.ref, t);
				return out;
			});
			const environment = await this.deps.agentEnvironment(conn.info, {
				withCredentials: conn.auth.kind === "agent",
			});
			const welcome = fitWelcome(
				buildWelcome({
					dispositions,
					heartbeatIntervalMs: Math.min(Math.round(this.leaseMs / 3), 0xffff_ffff),
					hostSnapshotIntervalMs: HOST_SNAPSHOT_INTERVAL_MS,
					telemetryAcks: conn.telemetryAcks,
					environment,
					peer: this.deps.peerWelcome(conn.project),
				}),
				this.deps.welcomeMaxBytes,
			);
			if (conn.welcome(welcome, this.deps.clock.now()) !== "sent") return;
			await this.#resendCancels(conn);
		});
	}

	/**
	 * Agent 重新连上时，对它上面仍在运行、但所属运行已被取消或所在子流程已被停止的任务重发取消指令（断线期间可能没收到）。
	 */
	async #resendCancels(conn: AgentConnection): Promise<void> {
		const orders = await engineTransaction(this.deps.db, async (tx) => {
			const rows = await tx
				.select({ task: tasks, run: runs, chain: chainInstances })
				.from(tasks)
				.innerJoin(runs, eq(runs.id, tasks.runId))
				.innerJoin(chainInstances, eq(chainInstances.id, tasks.chainInstanceId))
				.where(
					and(
						tasksOf(conn.ref),
						inArray(tasks.status, ON_AGENT),
						or(isNotNull(runs.cancelRequestedAt), isNotNull(chainInstances.stopTaskId)),
					),
				);
			const found: CancelOrder[] = [];
			for (const { task, run, chain } of rows) {
				const plan = await this.chain.plan(tx, run, chain);
				const node = plan.nodes.find((n) => n.id === task.nodeId);
				const cancelled = cancelledFor(run, node);
				if (!cancelled && !stoppedFor(chain, node)) continue;
				found.push({
					agent: conn.ref,
					taskId: task.id,
					attempt: task.attempt,
					force: cancelled && forced(run),
				});
			}
			return found;
		});
		for (const order of orders) this.sendCancel(order);
	}

	sendCancel(order: CancelOrder): void {
		this.deps.hub.connection(order.agent)?.send(
			create(ServerMessageSchema, {
				body: {
					case: "cancel",
					value: { taskId: order.taskId, attempt: order.attempt, force: order.force },
				},
			}),
		);
	}

	async onMessage(conn: AgentConnection, message: AgentMessage): Promise<void> {
		if (message.body.case === "result") {
			const result = message.body.value;
			const offset = conn.clock.offsetAt(result);
			try {
				await this.chain.event(async (step) => {
					await this.#applyResult(step, conn.ref, result, offset);
					await this.deps.releases.acked(step, conn.ref, result);
				});
			} catch (error) {
				// 数据库繁忙不是这份结果的问题：照常抛出，结果没有落定，Agent 没收到 Ack 会再发。
				if (isContention(error) || isBorrowTimeout(error)) throw error;
				// 结果写不进数据库（例如数据库拒绝其中的内容）：这次尝试以 node_error 结束（#207）。否则 Agent 收不到 Ack，
				// 重连后重发同一条结果，任务一直停在运行中。
				// 保存没有做完的：重做也一样，以 env_error 结束、不重试。
				const slow = isStatementTimeout(error);
				// 结果本身是有效的：#207 的「记成 node_error」是为了让它有个终态，但暂时性的写库失败
				// （数据库重启、主备切换、连接数满）重发就有可能成功，先记成失败反而把一条有效结果丢了
				// （默认 retries = 0，不会重跑）。删回 Ack、关流，由 Agent 重发，次数由它的上限兜住。
				// 语句没跑完（slow）除外：重做也一样，照原路以 env_error 结束、不重试。
				if (!slow && classifyResultError(error) === "transient") throw error;
				try {
					await this.chain.event(async (step) => {
						await this.#rejectResult(
							step,
							conn.ref,
							result,
							slow ? "控制面保存任务结果没有完成" : `控制面无法保存任务结果：${rootMessage(error)}`,
							offset,
							slow ? "env_error" : "node_error",
						);
						await this.deps.releases.acked(step, conn.ref, result);
					});
				} catch (rejected) {
					// 连记失败也写不进去（#1231）：
					// 暂时的（数据库连不上、争用、借不到连接、语句没跑完）——照常抛出，Agent 重连后重发，由它的重发上限兜住；
					// 永久的（同一条结果每次都会被拒绝）——回 Nack 让 Agent 丢掉这条结果，不再无限重连重发。
					// 这次尝试可能没能记成失败，任务会按心跳里少了它判 agent_lost，照常按重试配置重跑。
					if (classifyResultError(rejected) === "transient") throw rejected;
					// 原因写两条：第一次保存为什么失败、以及这次尝试为什么没能记成失败（判据是后者）。
					const reason = slow
						? `控制面保存任务结果没有完成，也没能记成失败：${rootMessage(rejected)}`
						: `控制面无法保存任务结果：${rootMessage(error)}；也没能记成失败：${rootMessage(rejected)}`;
					if (sendNack(conn, result, reason, this.deps.onAckSkipped)) {
						// 拒收后的尝试也算离手：Nack 时数据库写不进去，下一次心跳的事务里再记（released.ts）。
						this.#rememberNacked(conn.ref, result);
						this.deps.onNack?.({
							agent: conn.name,
							taskId: result.taskId,
							attempt: result.attempt,
							reason,
						});
					}
					return;
				}
			}
			sendAck(conn, result, this.deps.onAckSkipped);
		} else if (message.body.case === "started") {
			const started = message.body.value;
			const offset = conn.clock.offsetAt(started);
			await this.chain.event((step) => this.#started(step, conn.ref, started, offset));
		} else if (message.body.case === "heartbeat") {
			const { runningTasks, update } = message.body.value;
			const held = runningTasks.map(runningTaskRef);
			await this.chain.event(async (step) => {
				await this.#heartbeat(step, conn.ref, held);
				// 被放弃的尝试只看收到那次 Welcome 的连接的心跳（released.ts）。
				if (this.deps.hub.connection(conn.ref) === conn) {
					await this.deps.releases.heartbeat(step, conn.ref, held);
					await this.#releaseNacked(step, conn.ref);
				}
				// Welcome 之后的第一次心跳：Agent 已准备好环境，提交后立即派发排队中的任务（#219）。
				if (conn.preparingSince !== undefined) {
					step.touchedAgents.add(conn.ref);
					step.afterCommit.push(() => conn.heartbeat());
				}
			});
			// 不带更新状态的心跳不改变已保存的状态。
			if (update) await this.deps.hub.recordUpdate(conn, update);
		}
	}

	/**
	 * 立即更新（ADR 0014）：版本不一致、正在更新（下载中或等待任务结束）的在线 Agent 手上的任务立即以 agent_lost 失败（按重试配置在它这里重新排队，
	 * 等它以一致的版本重新连上再派发），事务提交后通知 Agent（UpdateNow）。Agent 按取消流程终止这些任务后照常上报结果，
	 * 控制面已不再等这些尝试，只回 Ack。
	 */
	updateNow(project: ProjectId, agentName: string): Promise<UpdateNowOutcome> {
		return this.chain.event(async (step) => {
			// 先确认 Agent 在这个项目里：别的项目的 Agent 和不存在一样（ADR 0029），不论它在不在线。
			const [known] = await step.tx
				.select({ name: agents.name })
				.from(agents)
				.where(and(eq(agents.projectId, project), eq(agents.name, agentName)));
			if (!known) return { ok: false, status: 404, code: "not_found", message: "agent not found" };
			const agent: AgentRef = { project, name: agentName };
			const conn = this.deps.hub.connection(agent);
			if (!conn) {
				return {
					ok: false,
					status: 409,
					code: "agent_offline",
					message: `agent ${agentName} is offline`,
				};
			}
			if (!this.deps.hub.versionMismatch(conn.info)) {
				return {
					ok: false,
					status: 409,
					code: "version_matches",
					message: `agent ${agentName} already runs the control plane version ${this.deps.hub.version}`,
				};
			}
			const update = conn.info.update;
			if (update?.state === "manual_upgrade_required") {
				return {
					ok: false,
					status: 409,
					code: "manual_upgrade_required",
					message: `agent ${agentName} cannot update itself: ${update.reason}`,
				};
			}
			// 只有确实在更新流程中（下载中、等待任务结束）的 Agent 收到指令后会替换自己；更新失败、正在替换，
			// 或还没有自更新能力的旧 Agent（不上报更新状态）终止任务没有意义。
			if (update?.state !== "downloading" && update?.state !== "waiting_for_tasks") {
				return {
					ok: false,
					status: 409,
					code: "not_updating",
					message: `agent ${agentName} is not updating itself (update state: ${update?.state ?? "none"})`,
				};
			}
			const held = await step.tx
				.select()
				.from(tasks)
				.where(and(tasksOf(agent), inArray(tasks.status, ON_AGENT)))
				.orderBy(asc(tasks.seq))
				.for("update");
			// 返回给调用方的是锁住的这些任务，在失败之前取（失败后状态就变了）；
			// 它们随即以 agent_lost 结束，不再有正在做的动作。
			const terminated = (
				await loadAgentTasks(
					step.tx,
					inArray(
						tasks.id,
						held.map((task) => task.id),
					),
				)
			).running.map((t) => ({ ...t.view, current_action: null }));
			for (const task of held) {
				await this.chain.failTask(step, task, "agent_lost", "Agent 立即更新，终止了这个任务");
			}
			// 与派发消息一样在事务提交后发出。
			step.assigns.push({
				conn,
				message: create(ServerMessageSchema, { body: { case: "updateNow", value: {} } }),
			});
			return { ok: true, terminated };
		});
	}

	/**
	 * 处理任务结果；按 task_id + attempt 幂等：只接受当前正在运行、且派发给该 Agent 的那次尝试。
	 * `endOffset` 是结果里的时钟读数算出的结束时的时钟偏差（#175）；结束时间仍是处理这条结果的时刻。
	 */
	async #applyResult(
		step: Step,
		agent: AgentRef,
		result: TaskResult,
		endOffset?: ClockOffset,
	): Promise<void> {
		const task = await this.#resultTask(step, agent, result);
		if (!task) return;

		if (result.status !== ProtoTaskStatus.SUCCESS) {
			const kind = ERROR_KINDS[result.error?.kind ?? ProtoErrorKind.UNSPECIFIED] ?? "node_error";
			const message = result.error?.message ?? "";
			await this.chain.failTask(
				step,
				task,
				kind,
				kind === "timeout" ? await this.#withTimeoutHint(step, task, message) : message,
				{
					cancelled: result.status === ProtoTaskStatus.CANCELLED,
					endOffset,
					location: result.error?.location,
				},
			);
			return;
		}
		let outputs: unknown;
		try {
			outputs = result.outputsJson === "" ? {} : JSON.parse(result.outputsJson);
		} catch {
			outputs = undefined;
		}
		if (outputs === null || typeof outputs !== "object" || Array.isArray(outputs)) {
			await this.chain.failTask(step, task, "node_error", "task outputs must be a JSON object", {
				endOffset,
			});
			return;
		}
		const { run, chain, index, node } = await this.chain.locate(step.tx, task);
		const masked = await this.deps.masking.outputs(
			step,
			run,
			task.id,
			outputs as Record<string, unknown>,
		);
		if (await endTaskWithOutputs(step, run, task.id, { ...masked, endOffset }, this.#quota)) {
			await this.chain.advance(step, run, chain, index + 1);
			return;
		}
		const limitBytes = this.#quota.outputLimitBytes;
		const message = runOutputQuotaMessage({ node: nodeNameWithId(node), limitBytes });
		await this.chain.failTask(step, task, "env_error", message, { endOffset });
	}

	/** 超时失败的错误信息：用的是平台默认的超时时，Agent 报的原文后面另起一行补一句怎么办（timeout-hint.ts）。 */
	async #withTimeoutHint(step: Step, task: TaskRow, message: string): Promise<string> {
		const { run, node } = await this.chain.locate(step.tx, task);
		if (node.kind !== "package") return message;
		const document = await this.chain.document(step.tx, run.orchestrationVersionId);
		const hint = await platformTimeoutHint(
			step.tx,
			run.projectId,
			document,
			node.id,
			task.agentName,
		);
		return hint ? `${message}\n${hint}` : message;
	}

	/**
	 * 结果对应的任务：只接受当前正在运行、且派发给该 Agent 的那次尝试（锁住这一行），否则为 undefined。
	 */
	async #resultTask(step: Step, agent: AgentRef, result: TaskResult): Promise<TaskRow | undefined> {
		if (!isUuid(result.taskId)) return undefined;
		const [task] = await step.tx
			.select()
			.from(tasks)
			.where(eq(tasks.id, result.taskId))
			.for("update");
		// 准入的判断（`reports/report-admission.ts` 的结果那条规则）：派给这台 Agent、尝试号对、还在派发阶段或执行阶段。
		const rule = REPORT_RULES.result;
		if (rejectionOf(rule, task && reportTask(task), agent, result) || !accepting(rule, task)) {
			return undefined;
		}
		step.touchedAgents.add(agent);
		return task;
	}

	/** 记下被拒收（Nack）的尝试：下一次心跳的事务里记成离手（#1231）。 */
	#rememberNacked(agent: AgentRef, ref: { taskId: string; attempt: number }): void {
		const key = agentKey(agent);
		const pending = this.#nacked.get(key) ?? [];
		if (!pending.some((r) => r.taskId === ref.taskId && r.attempt === ref.attempt)) {
			pending.push({ taskId: ref.taskId, attempt: ref.attempt });
		}
		this.#nacked.set(key, pending);
	}

	/** 心跳：把拒收之后还没记成离手的尝试记成离手（#1231）。心跳的事务提交了才从清单里拿掉，失败就留到下一次。 */
	async #releaseNacked(step: Step, agent: AgentRef): Promise<void> {
		const key = agentKey(agent);
		const pending = this.#nacked.get(key);
		if (pending === undefined || pending.length === 0) return;
		const done = new Set(await this.deps.releases.nacked(step, agent, pending));
		step.afterCommit.push(() => {
			const left = (this.#nacked.get(key) ?? []).filter(
				(ref) => !done.has(`${ref.taskId}:${ref.attempt}`),
			);
			if (left.length === 0) this.#nacked.delete(key);
			else this.#nacked.set(key, left);
		});
	}

	/** 结果写不进数据库时（{@link DispatchProtocol.onMessage}）：这次尝试以 node_error 失败，错误信息写明原因。 */
	async #rejectResult(
		step: Step,
		agent: AgentRef,
		result: TaskResult,
		message: string,
		endOffset?: ClockOffset,
		kind: ErrorKind = "node_error",
	): Promise<void> {
		const task = await this.#resultTask(step, agent, result);
		if (!task) return;
		await this.chain.failTask(step, task, kind, message, {
			cancelled: result.status === ProtoTaskStatus.CANCELLED,
			endOffset,
		});
	}

	/**
	 * TaskStarted（#1 评审）：执行器子进程已经启动，任务从派发阶段进入 running；
	 * 耗时从这里开始（Agent 也从这时开始计算超时）。只接受派发给该 Agent 的当前尝试。
	 * `startOffset` 是 TaskStarted 里的时钟读数算出的开始时的时钟偏差（#175）；由 Hello / 心跳补记开始时没有。
	 */
	async #started(
		step: Step,
		agent: AgentRef,
		ref: { taskId: string; attempt: number },
		startOffset?: ClockOffset,
	) {
		if (!isUuid(ref.taskId)) return;
		const [task] = await step.tx
			.update(tasks)
			.set({
				status: "running",
				startedAt: step.now,
				leaseExpiresAt: this.#leaseFrom(step.now),
				startClockOffsetMs: startOffset?.offsetMs ?? null,
				startClockOffsetMeasuredAt: startOffset?.measuredAt ?? null,
			})
			.where(
				and(
					eq(tasks.id, ref.taskId),
					eq(tasks.attempt, ref.attempt),
					tasksOf(agent),
					eq(tasks.status, "dispatched"),
				),
			)
			.returning({ runId: tasks.runId });
		if (task) step.touchedRuns.add(task.runId);
	}

	/**
	 * Agent 心跳（#15，#1 评审）：只为 Agent 上报的手上任务续约；控制面认为派发给它、
	 * 但连续两次心跳都没有上报的任务以 agent_lost 失败（第一次可能是心跳与派发消息在路上交错）。
	 */
	async #heartbeat(step: Step, agent: AgentRef, held: RunningTaskRef[]): Promise<void> {
		const mine = await step.tx
			.select()
			.from(tasks)
			.where(and(tasksOf(agent), inArray(tasks.status, ON_AGENT)))
			.orderBy(asc(tasks.seq))
			.for("update");
		await renewHeld(this.chain, step, agent, mine, held, {
			lease: this.#leaseFrom(step.now),
			missing: "连续两次心跳都没有上报这个任务",
			suspects: this.#heartbeats,
		});
		for (const t of held) {
			if (t.started) await this.#started(step, agent, t);
		}
	}

	/**
	 * 把排队中的任务派发给已准备好环境的 Agent，直到槽位用满。调用方需持有锁。
	 * 准备环境期间（Welcome 之后、第一次心跳之前）不派发，任务留在队列里、不计租约（#219）。
	 * 版本与控制面不一致的 Agent 不派新任务（ADR 0014），任务留在队列里，等它更新后重新连上再派。
	 * 按小批进行（dispatch-queue.ts）。
	 */
	dispatch(agent: AgentRef): Promise<void> {
		return this.#rounds.dispatch(agent);
	}

	/**
	 * 一次事件的结局不明（连接在提交前后断了，见 `db/connection-error.ts`）：这次事件涉及的 Agent 的派发没做成，
	 * 也不会有人再为它们发事件——记下来由周期扫描补派（#646）。调用方要持有锁（和 {@link dispatch} 一样）。
	 */
	deferUnconfirmed(agents: Iterable<AgentRef>): void {
		this.#rounds.deferUnconfirmed(agents);
	}

	/**
	 * 控制面启动时顺延租约和排队超时，给 Agent 重连的时间（{@link extendForRecovery}）；升级前正在等待、
	 * 节点已被移除的任务按配置错误失败（removed-nodes.ts）。
	 */
	async recover(
		onError?: (error: unknown, task: { id: string; runId: string }) => void,
	): Promise<void> {
		// 启动时把租约顺延到 grace 已经盖住了停机的那一段，断连期间记下的「读得到」不再适用。
		this.#reachableAt = this.deps.clock.now().getTime();
		this.#outage = false;
		const grace = this.#leaseFrom(this.deps.clock.now());
		await this.deps.mutex.run(() => extendForRecovery(this.deps.db, grace));
		await failRemovedWaits(this.chain, this.deps.db, onError);
		await failForeignAgentTasks(this.chain, this.deps.db, onError);
	}

	/** 周期扫描：租约过期（agent_lost）与排队超时（env_error），返回失败的任务数（模块级的 {@link expireTasks}）。 */
	async expireTasks(): Promise<number> {
		const now = this.deps.clock.now();
		// 上一轮碰到繁忙：隔一段再来。
		if (this.#idleUntil > now.getTime()) return 0;
		try {
			// 提交之后没派发成的 Agent 在这里补派，排在「没有到期任务就返回」之前。
			await this.#rounds.redispatchDeferred();
			// 读不到数据库的那一段之后第一次读到：先按那一段顺延到期的租约，再判到期（#646）。没顺延成的话这一轮不判。
			await this.#shiftAfterOutage();
			const count = await expireTasks(this.chain, this.deps.db, now, this.deps.hub);
			// 这一轮读到了库：以后要算「读不到的那一段」，起点从这里算。
			if (!this.#outage) this.#reachableAt = this.deps.clock.now().getTime();
			return count;
		} catch (error) {
			// 争用、语句超时是库忙：隔一段再来。借不到连接不是——那是读不到库（借连接已经等过了），按下面记下「断过」，
			// 恢复后马上按那一段顺延；再推迟一轮只会把恢复往后拖（#1332）。
			if (isContention(error) || isStatementTimeout(error))
				this.#idleUntil = this.deps.clock.now().getTime() + ENGINE_LOCK_TIMEOUT_MS;
			// 读库真的失败：只记下「断过」，起点是最后一次读到库的时刻，不用这一轮开始时抓的 now——它可能已经过时（#1320）。
			if (isConnectionError(error) || isBorrowTimeout(error)) this.#outage = true;
			throw error;
		}
	}

	/**
	 * 读不到数据库过后第一次读到：按读不到的那一段（{@link #reachableAt} 到现在）把已经到期的租约和排队超时顺延一次，
	 * 最多一个租约的两倍；顺延做成了才算恢复。顺延量到上限时照这个量顺延，之后照常判到期——连着读不到太久的话，
	 * 真的失联的 Agent 仍然会被判丢，不会因为一直读不到而无限延长租约。
	 */
	async #shiftAfterOutage(): Promise<void> {
		if (!this.#outage) return;
		await this.deps.mutex.run(async () => {
			// 排队等锁的这一会儿可能已经有人顺延过（recover），也拿新鲜的时钟重新算这一段。
			if (!this.#outage) return;
			const now = this.deps.clock.now();
			const shift = Math.min(Math.max(now.getTime() - this.#reachableAt, 0), this.leaseMs * 2);
			await shiftExpiredDeadlines(this.deps.db, now, shift);
			this.#reachableAt = this.deps.clock.now().getTime();
			this.#outage = false;
		});
	}
}
