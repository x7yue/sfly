import { nameWithId, shortId } from "@sfly/orchestration";
import type { SlotHolderView } from "@sfly/schema";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or } from "drizzle-orm";
import type { AgentConnection } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import { connectionBlock, freeSlots } from "../agents/dispatch-gate.js";
import { slotHolders } from "../agents/slot-holders.js";
import type { Db, Tx } from "../db/database.js";
import { ON_AGENT, tasks } from "../db/schema.js";
import type { RunningTaskRef } from "../gateway/agent-gateway.js";
import { anyTask, type ChainDriver, type Step, type TaskRow, taskAgent } from "./step.js";

/**
 * 租约与恢复（#15，docs/SEMANTICS.md §3.3）：
 * - 派发给 Agent 的任务（dispatched / running）有租约，Agent 的心跳只为它上报的手上任务续约；
 *   租约过期、或连续两次心跳都没有上报的任务以 agent_lost 失败；
 * - 排队超过 queue_timeout 的任务以 env_error 失败；
 * - 控制面重启时给租约和排队超时留出 Agent 重连的时间。
 * 都在引擎的互斥锁下执行（调用方负责），是否到期只看注入的时钟。
 */

/** 运行中任务的默认租约：30 秒；Agent 按它的三分之一（10 秒）发送心跳（#15）。 */
export const DEFAULT_LEASE_MS = 30_000;

/**
 * 控制面启动时：运行、链实例和任务的状态都在 PG 里，不需要重放；
 * 只是停机期间 Agent 无法心跳、也无法被派发，所以把已经（或即将）到期的租约和排队超时
 * 顺延到 grace（至少一个租约之后），给 Agent 重新连接、在 Hello 里上报手上任务的时间。
 */
export async function extendForRecovery(db: Db, grace: Date): Promise<void> {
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
export class MissedHeartbeats {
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
export async function renewHeld(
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
export async function expireTasks(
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
export interface QueueTimeoutHub {
	connection(agent: AgentRef): Pick<AgentConnection, "ready" | "info"> | undefined;
	versionMismatch(info: { agent_version: string }): boolean;
}

/** 排队超时：env_error，不重试（docs/SEMANTICS.md §3.3）；报错写明 Agent 没接的原因（{@link queueTimeoutReason}）。 */
export async function queueTimedOut(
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
