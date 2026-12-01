import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import {
	nameWithId,
	nodeAgentNotRegistered,
	nodeNameWithId,
	referencesRunState,
	shortId,
} from "@sfly/orchestration";
import {
	type AgentMessage,
	ErrorKind as ProtoErrorKind,
	TaskStatus as ProtoTaskStatus,
	ServerMessageSchema,
	TaskAction,
	type TaskResult,
} from "@sfly/proto";
import {
	lockedVersion,
	type RunningTaskView,
	type RunState,
	type SlotHolderView,
} from "@sfly/schema";
import { and, asc, count, eq, inArray, isNotNull, isNull, lt, lte, or } from "drizzle-orm";
import type { ClockOffset } from "../agents/agent-clock.js";
import type { AgentEnvironmentFor } from "../agents/agent-environment.js";
import type { AgentConnection, AgentHub } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import { loadAgentTasks } from "../agents/agent-tasks.js";
import { connectionBlock, freeSlots } from "../agents/dispatch-gate.js";
import type { PeerWelcomeFor } from "../agents/peer-welcome.js";
import { slotHolders } from "../agents/slot-holders.js";
import { mintTaskCredential } from "../agents/task-credentials.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { isDatabaseError } from "../db/errors.js";
import { agents, chainInstances, type ErrorKind, ON_AGENT, runs, tasks } from "../db/schema.js";
import { type RunningTaskRef, runningTaskRef } from "../gateway/agent-gateway.js";
import type { ProjectId } from "../projects/project-id.js";
import { workbenchOf } from "../projects/project-workbench.js";
import { accepting, REPORT_RULES, rejectionOf, reportTask } from "../reports/report-admission.js";
import { RunStateError, runStateForDispatch, type SelfNode } from "../runs/run-state-source.js";
import { withheldNote } from "../runs/withheld-secrets.js";
import { allowsSecretsOnWorkbench, workbenchDispatchProblem } from "../runs/workbench-secrets.js";
import type { Mutex } from "../util/mutex.js";
import { isUuid } from "../util/uuid.js";
import type { AssignContent, AssignContentOf } from "./assign-content.js";
import type { ChainPlan, PackageNode } from "./chain.js";
import { failForeignAgentTasks } from "./foreign-agent-tasks.js";
import type { Releases } from "./released.js";
import { failRemovedWaits } from "./removed-nodes.js";
import {
	anyTask,
	type CancelOrder,
	type ChainDriver,
	type ChainRow,
	cancelledFor,
	endTask,
	forced,
	type RunRow,
	type Step,
	stoppedFor,
	type TaskRow,
	taskAgent,
	tasksOf,
} from "./step.js";
import { platformTimeoutHint } from "./timeout-hint.js";
import {
	otherVersionsInUse,
	recordVersionConflicts,
	versionInUseMessage,
} from "./version-conflict.js";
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

/** 每个 Agent（项目 + 名字）上一次心跳没有上报的任务（`task_id:attempt`）；只在内存里，重连时清空。 */
class MissedHeartbeats {
	#missed = new Map<string, Set<string>>();

	/** 记下这次没有上报的任务，返回上一次也没有上报的那些。 */
	record(agent: AgentRef, missing: string[]): Set<string> {
		const before = this.#missed.get(agentKey(agent)) ?? new Set();
		this.#missed.set(agentKey(agent), new Set(missing));
		return new Set(missing.filter((key) => before.has(key)));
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
	const lost = options.suspects
		? options.suspects.record(agent, missing.map(keyOf))
		: new Set(missing.map(keyOf));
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
		for (const task of due) {
			if (task.status === "queued") await queueTimedOut(driver, step, task, hub);
			else if (preparing(hub, task)) continue;
			else await agentLost(driver, step, task, "任务租约已过期");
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
): Promise<void> {
	const seconds = Math.round(
		((task.queueExpiresAt?.getTime() ?? 0) - task.queuedAt.getTime()) / 1000,
	);
	await driver.failTask(
		step,
		task,
		"env_error",
		`排队超过 ${seconds} 秒仍未派发：Agent ${task.agentName} ${await queueTimeoutReason(step.tx, hub, task)}`,
	);
}

/**
 * 排队超时那一刻任务的 Agent 为什么没接（#475）。和派发用同一段闸门（`agents/dispatch-gate.ts`），顺序也一样：
 * 不在线；在线、还在准备环境（Welcome 之后、第一次心跳之前，#219）；版本和控制面不一致；槽位都被占着，这时写出槽位数和
 * 占着槽位的是哪些运行的哪些节点（含别的运行的，`slotHolders`）。都满足的情况只在槽位刚空出来、还没派发时碰到（派发时发现它
 * 已经过了排队超时）：同样写出槽位数和现在占着的。
 */
async function queueTimeoutReason(tx: Tx, hub: QueueTimeoutHub, task: TaskRow): Promise<string> {
	const agent = taskAgent(task);
	const conn = agent && hub.connection(agent);
	const block = connectionBlock(conn, conn ? hub.versionMismatch(conn.info) : false);
	if (block === "offline" || !agent || !conn) return "不在线";
	if (block === "preparing") return "一直在准备环境";
	if (block === "version_mismatch")
		return "的版本和控制面不一致，不派新任务（等它更新之后重新连上）";
	const { slots } = conn.info;
	const { holders, occupied } = await slotHolders(tx, agent);
	const listed = holders.map(holderLabel).join("、");
	if (freeSlots(slots, occupied) === 0) return `的 ${slots} 个槽位都被占着：${listed}`;
	return `的 ${slots} 个槽位一直被占着，空出来时任务已经排队超时（现在占着 ${occupied} 个${occupied > 0 ? `：${listed}` : ""}）`;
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
	/** 写入时打码（write-masking.ts）。 */
	masking: WriteMasking;
	/** 尝试离开 Agent 之手、删除运行的加密副本（released.ts）。 */
	releases: Releases;
	/** 运行的链接（控制台里的运行页），派发时版本冲突的说明里用（version-conflict.ts）。 */
	runLink: (project: string, runId: string) => string;
}

/** 任务派发协议的各个事件（见文件开头）。 */
export class DispatchProtocol {
	/** 上一次心跳没有上报的任务（{@link renewHeld}）。 */
	readonly #heartbeats = new MissedHeartbeats();

	constructor(
		private readonly deps: DispatchDeps,
		private readonly chain: ChainDriver,
	) {}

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
				const out = held.map((t) => ({
					taskId: t.taskId,
					attempt: t.attempt,
					action: kept(t) ? TaskAction.CONTINUE : TaskAction.ABANDON,
				}));
				this.#heartbeats.reset(conn.ref);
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
			conn.welcome(
				create(ServerMessageSchema, {
					body: {
						case: "welcome",
						value: {
							dispositions,
							heartbeatIntervalMs: Math.min(Math.round(this.leaseMs / 3), 0xffff_ffff),
							...environment,
							...this.deps.peerWelcome(conn.project),
						},
					},
				}),
				this.deps.clock.now(),
			);
			await this.#resendCancels(conn);
		});
	}

	/**
	 * Agent 重新连上时，对它上面仍在运行、但所属运行已被取消或所在子流程已被停止的任务重发取消指令（断线期间可能没收到）。
	 */
	async #resendCancels(conn: AgentConnection): Promise<void> {
		const rows = await this.deps.db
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
		for (const { task, run, chain } of rows) {
			const plan = await this.deps.db.transaction((tx) => this.chain.plan(tx, run, chain));
			const node = plan.nodes.find((n) => n.id === task.nodeId);
			const cancelled = cancelledFor(run, node);
			if (!cancelled && !stoppedFor(chain, node)) continue;
			this.sendCancel({
				agent: conn.ref,
				taskId: task.id,
				attempt: task.attempt,
				force: cancelled && forced(run),
			});
		}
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
				// 结果写不进数据库（例如数据库拒绝其中的内容）：这次尝试以 node_error 结束（#207）。否则 Agent 收不到 Ack，
				// 重连后重发同一条结果，任务一直停在运行中。连这一步也失败时（数据库不可用）照常抛出，由 Agent 重连后重发。
				await this.chain.event(async (step) => {
					await this.#rejectResult(
						step,
						conn.ref,
						result,
						`控制面无法保存任务结果：${rootMessage(error)}`,
						offset,
					);
					await this.deps.releases.acked(step, conn.ref, result);
				});
			}
			conn.send(
				create(ServerMessageSchema, {
					body: { case: "ack", value: { taskId: result.taskId, attempt: result.attempt } },
				}),
			);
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
				}
				// Welcome 之后的第一次心跳：Agent 已准备好环境，提交后立即派发排队中的任务（#219）。
				if (conn.heartbeat()) step.touchedAgents.add(conn.ref);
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
		const { run, chain, index } = await this.chain.locate(step.tx, task);
		await endTask(step, task.id, {
			status: "success",
			outputs: await this.deps.masking.outputs(
				step,
				run,
				task.id,
				outputs as Record<string, unknown>,
			),
			endOffset,
		});
		await this.chain.advance(step, run, chain, index + 1);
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

	/** 结果写不进数据库时（{@link DispatchProtocol.onMessage}）：这次尝试以 node_error 失败，错误信息写明原因。 */
	async #rejectResult(
		step: Step,
		agent: AgentRef,
		result: TaskResult,
		message: string,
		endOffset?: ClockOffset,
	): Promise<void> {
		const task = await this.#resultTask(step, agent, result);
		if (!task) return;
		await this.chain.failTask(step, task, "node_error", message, {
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
	 */
	async dispatch(agent: AgentRef): Promise<void> {
		const conn = this.deps.hub.connection(agent);
		// 能不能派发由 agents/dispatch-gate.ts 判断（页面上「排队中的任务在等什么」用的是同一段判断）。
		if (!conn || connectionBlock(conn, this.deps.hub.versionMismatch(conn.info)) !== null) return;
		await this.chain.step(async (step) => {
			const [running] = await step.tx
				.select({ n: count() })
				.from(tasks)
				.where(and(tasksOf(agent), inArray(tasks.status, ON_AGENT)));
			let free = freeSlots(conn.info.slots, running?.n ?? 0);
			if (free <= 0) return;
			const queued = await step.tx
				.select()
				.from(tasks)
				.where(and(tasksOf(agent), eq(tasks.status, "queued")))
				.orderBy(asc(tasks.queuedAt), asc(tasks.seq))
				.for("update");
			if (queued.length === 0) return;
			for (const task of queued) {
				if (free <= 0) break;
				// 周期扫描还没来得及处理的排队超时任务不再派发。
				if (task.queueExpiresAt && task.queueExpiresAt <= step.now) {
					// 这里连接已准备好、有空闲槽位：原因写的是槽位刚空出来（queueTimedOut 按派发同一段闸门判断）。
					await queueTimedOut(this.chain, step, task, this.deps.hub);
					continue;
				}
				const message = await this.#prepareAssign(step, conn, task);
				if (!message) continue;
				step.assigns.push({ conn, message });
				free--;
			}
		});
	}

	/**
	 * 把任务标记为 dispatched（派发即设租约）并返回要发给 Agent 的派发消息。派发什么由派发内容回答
	 * （assign-content.ts）；它说不能派发、或者准备它的过程中出错时，任务以 config_error 或 env_error 失败（不重试），
	 * 返回 undefined：一个任务准备不好不能卡住这台 Agent 上排在它后面的任务（见 {@link DispatchProtocol.#assignContent}）。
	 */
	async #prepareAssign(step: Step, conn: AgentConnection, task: TaskRow) {
		const { run, chain, plan, index, node } = await this.chain.locate(step.tx, task);
		if (node.kind !== "package") throw new Error(`task ${task.id} is not a package node`);
		// 任务只派发给连接在这次运行所在的项目里的 Agent：别的项目的 Agent 和没有注册过一样，任务按配置错误失败
		// （不重试），说明和入队时、预检时的一样。入队时已经核对过；这里是升级前已经入队的，和入队之后 Agent
		// 才换了项目的。Agent 的项目从凭据得出（#492），所以**以连接的项目为准**，不是库里登记记录的项目：
		// 连接的项目和登记一致由 `AgentHub.attach` 在锁里保证，这里是派发前的最后一道核对。
		if (conn.project !== run.projectId) {
			await this.chain.failTask(
				step,
				task,
				"config_error",
				nodeAgentNotRegistered(nodeNameWithId(node), conn.name),
			);
			return undefined;
		}
		const document = await this.chain.document(step.tx, run.orchestrationVersionId);
		const packageVersion = lockedVersion(document.packages, node.package) ?? "";
		// 这台 Agent 上同一个节点包的另一个版本正在执行：装上这个版本会换掉它的代码（#449）。预检拦过，这里是预检之后
		// 别的运行先派发到这台 Agent 上的。任务以 env_error 失败、不重试，不发给 Agent。
		const inUse = await otherVersionsInUse(step.tx, conn.ref, node.package, packageVersion);
		if (inUse.length > 0) {
			const message = versionInUseMessage(node, packageVersion, conn.name, inUse, {
				now: step.now,
				runLink: this.deps.runLink,
			});
			await recordVersionConflicts(step.tx, [
				{
					at: step.now,
					stage: "dispatch",
					projectId: run.projectId,
					agentName: conn.name,
					package: node.package,
					version: packageVersion,
					message,
				},
			]);
			await this.chain.failTask(step, task, "env_error", message);
			return undefined;
		}
		const content = await this.#assignContent(step, conn, task, {
			run,
			chain,
			plan,
			index,
			node,
			packageVersion,
		});
		if (!content.ok) {
			let message = content.message;
			if (content.inputs) {
				const inputs = await this.deps.masking.record(step, run, content.inputs);
				await step.tx.update(tasks).set({ inputs }).where(eq(tasks.id, task.id));
				if (run.secretsWithheld) {
					message += withheldNote(node.inputs, content.inputs, chain.params, plan.entry.params);
				}
			}
			await this.chain.failTask(step, task, content.kind, message);
			return undefined;
		}

		const inputs = await this.deps.masking.record(step, run, content.inputs);
		// 带 secret 值的任务不派到工作台（#497）：输入打码前后不一样就是带着原值（secret 参数、经子流程参数传进来的、上游的原样输出）。
		if (
			!allowsSecretsOnWorkbench(run) &&
			!isDeepStrictEqual(inputs, content.inputs) &&
			conn.name === (await workbenchOf(step.tx, run.projectId))
		) {
			await step.tx.update(tasks).set({ inputs }).where(eq(tasks.id, task.id));
			const problem = workbenchDispatchProblem(nodeNameWithId(node), conn.name);
			await this.chain.failTask(step, task, "config_error", problem);
			return undefined;
		}

		// 派发阶段（下载、安装、启动）：Agent 上报 TaskStarted 后才记为 running（#started）。
		await step.tx
			.update(tasks)
			.set({
				status: "dispatched",
				inputs,
				referencedFeishuBots: content.referencedFeishuBots,
				leaseExpiresAt: this.#leaseFrom(step.now),
			})
			.where(eq(tasks.id, task.id));
		step.touchedRuns.add(run.id);
		// 任务凭据：只在这次尝试有效，SDK 下载产物用（ADR 0029「凭据」）；和「派发中」的状态在同一个事务里。
		const taskToken = await mintTaskCredential(
			step.tx,
			{ id: task.id, projectId: run.projectId },
			conn.credentialId,
			step.now,
		);
		return create(ServerMessageSchema, {
			body: { case: "assign", value: { ...content.assign, taskToken } },
		});
	}

	/**
	 * 回答这个任务的派发内容：本链的作用域、`${{ run.state }}`（ADR 0031：只在这个节点的输入里引用它时才读运行状态，
	 * 读取和把这次尝试记为「准备中」在同一个事务里，没有引用它的节点的派发没有多出任何查询）、派发内容（assign-content.ts）。
	 *
	 * 准备这个任务的内容时出错，不能让整个派发的事务回滚：回滚之后这台 Agent 上排在它后面的任务全部派发不出去，
	 * 每次扫描又从它开始重来。所以出错就让这个任务以 config_error 失败（不重试），错误信息写明原因，同一个事务里别的任务照常派发：
	 * - 读运行状态：在保存点里读，数据库报错也只回滚到这里（事务不会中止），转成 {@link RunStateError}；
	 * - 其余的 JS 错误（解析、序列化、元信息不合法……）：按「准备派发内容时出错：原因」失败；
	 * - 没有保存点保护时数据库报错（事务已经中止，再写什么都会失败）原样抛出，不是这个任务的问题，和以前一样。
	 */
	async #assignContent(
		step: Step,
		conn: AgentConnection,
		task: TaskRow,
		at: {
			run: RunRow;
			chain: ChainRow;
			plan: ChainPlan;
			index: number;
			node: PackageNode;
			packageVersion: string;
		},
	): Promise<AssignContent> {
		try {
			const scope = await this.chain.scope(step, at.run, at.chain, at.plan, at.index);
			if (referencesRunState(at.node.inputs)) {
				scope.runState = await this.#runState(step.tx, at.run.id, {
					chain_instance_id: at.chain.id,
					node_id: at.node.id,
				});
			}
			return await this.deps.assignContent(step.tx, {
				task,
				project: at.run.projectId,
				node: at.node,
				packageVersion: at.packageVersion,
				scope,
				target: conn,
				grantedAgents: at.run.grantedAgents,
			});
		} catch (error) {
			if (error instanceof RunStateError) {
				return { ok: false, kind: "config_error", message: error.message };
			}
			if (isDatabaseError(error)) throw error;
			return {
				ok: false,
				kind: "config_error",
				message: `准备派发内容时出错：${rootMessage(error)}`,
			};
		}
	}

	/** 读这次运行此刻的状态：在保存点里读，出错（含数据库报错）时只回滚到保存点，转成 {@link RunStateError}。 */
	async #runState(tx: Tx, runId: string, self: SelfNode): Promise<RunState> {
		try {
			return await tx.transaction((savepoint) => runStateForDispatch(savepoint, runId, self));
		} catch (error) {
			if (error instanceof RunStateError) throw error;
			throw new RunStateError(
				`解析 \${{ run.state }} 失败：读取这次运行的状态时出错：${rootMessage(error)}`,
			);
		}
	}

	/**
	 * 控制面启动时顺延租约和排队超时，给 Agent 重连的时间（{@link extendForRecovery}）；升级前正在等待、
	 * 节点已被移除的任务按配置错误失败（removed-nodes.ts）。
	 */
	async recover(
		onError?: (error: unknown, task: { id: string; runId: string }) => void,
	): Promise<void> {
		const grace = this.#leaseFrom(this.deps.clock.now());
		await this.deps.mutex.run(() => extendForRecovery(this.deps.db, grace));
		await failRemovedWaits(this.chain, this.deps.db, onError);
		await failForeignAgentTasks(this.chain, this.deps.db, onError);
	}

	/** 周期扫描：租约过期（agent_lost）与排队超时（env_error），返回失败的任务数（模块级的 {@link expireTasks}）。 */
	expireTasks(): Promise<number> {
		return expireTasks(this.chain, this.deps.db, this.deps.clock.now(), this.deps.hub);
	}
}
