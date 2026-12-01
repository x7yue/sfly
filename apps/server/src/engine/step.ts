import type { ResolveScope } from "@sfly/orchestration";
import type { ServerMessage } from "@sfly/proto";
import type { StoredNode, StoredOrchestrationDocument } from "@sfly/schema";
import { and, eq, type SQL } from "drizzle-orm";
import type { ClockOffset } from "../agents/agent-clock.js";
import type { AgentConnection } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import type { Db, Tx } from "../db/database.js";
import { type chainInstances, type ErrorKind, ON_AGENT, type runs, tasks } from "../db/schema.js";
import type { PendingNotifications } from "../feishu/engine-notifications.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ChainPlan } from "./chain.js";
import { isAlways } from "./failures.js";
import { taskId } from "./ids.js";

export type RunRow = typeof runs.$inferSelect;
export type ChainRow = typeof chainInstances.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;

/**
 * 一次状态迁移的上下文（engine.ts 的 #step）：同一事务里推进链；事务提交后发布运行变化、
 * 发送取消指令和派发消息，再对涉及的 Agent 尝试派发。
 */
export interface Step {
	tx: Tx;
	now: Date;
	touchedAgents: AgentSet;
	/** 状态有变化的运行；提交后通知订阅者（SSE）。 */
	touchedRuns: Set<string>;
	/** 提交后发给 Agent 的取消指令（#12）。 */
	cancels: CancelOrder[];
	/** 提交后发给 Agent 的派发消息。 */
	assigns: Array<{ conn: AgentConnection; message: ServerMessage }>;
	/** 飞书通知在事务里留下的、提交后才能做的收尾（唤醒投递；src/feishu/engine-notifications.ts）。 */
	notifications: PendingNotifications;
	/** 事务提交之后才能做的收尾（推送会话里的平台记录：订阅的一方收到时库里要读得到它）；不等它们，不抛出。 */
	afterCommit: Array<() => void>;
}

export interface CancelOrder {
	agent: AgentRef;
	taskId: string;
	attempt: number;
	force: boolean;
}

/** 任务在执行计划里的位置。 */
export interface Located {
	run: RunRow;
	chain: ChainRow;
	plan: ChainPlan;
	/** 节点在链上的下标。 */
	index: number;
	node: StoredNode;
}

/**
 * 引擎（链的状态机）提供给派发协议（dispatch-protocol.ts）和已移除节点、别的项目的 Agent 手上的任务（removed-nodes.ts、
 * foreign-agent-tasks.ts）的操作。调用方都已持有引擎的互斥锁（`event` 自己拿），并在同一个 Step（事务）里完成迁移。
 */
export interface ChainDriver {
	/** 在锁内开一个事务处理事件（见 Engine.#event）。 */
	event<T>(handle: (step: Step) => Promise<T>): Promise<T>;
	/** 同 `event`，但调用方已持有锁（见 Engine.#step）。 */
	step<T>(handle: (step: Step) => Promise<T>): Promise<T>;
	/** 任务在执行计划里的位置。 */
	locate(tx: Tx, task: TaskRow): Promise<Located>;
	/** 运行绑定的场景版本的文档（按版本缓存）。 */
	document(tx: Tx, versionId: string): Promise<StoredOrchestrationDocument>;
	/** 链实例的执行计划。 */
	plan(tx: Tx, run: RunRow, chain: ChainRow): Promise<ChainPlan>;
	/** 链上第 index 个节点解析输入用的作用域（入口参数、上游输出、子流程参数）。 */
	scope(
		step: Step,
		run: RunRow,
		chain: ChainRow,
		plan: ChainPlan,
		index: number,
	): Promise<ResolveScope>;
	/** 从链上第 index 个节点开始推进。 */
	advance(step: Step, run: RunRow, chain: ChainRow, index: number): Promise<void>;
	/**
	 * 任务失败：取消、停止的处置（{@link dispositionOf}），按规则重试或推进链。`cancelled`：Agent 上报的是取消的结果；
	 * `endOffset`：结果里的时钟读数算出的结束时的时钟偏差；`location`：失败的位置。
	 */
	failTask(
		step: Step,
		task: TaskRow,
		kind: ErrorKind,
		message: string,
		options?: { cancelled?: boolean; endOffset?: ClockOffset; location?: string },
	): Promise<void>;
}

/** 任务由 Agent 负责（派发阶段或执行阶段）。 */
export const onAgent = (task: TaskRow) => (ON_AGENT as readonly string[]).includes(task.status);

/** 任务行上「结束时的时钟偏差」两列的值；没有偏差（结果没带读数、不是 Agent 上报的结束）时不写这两列。 */
const endClockOffset = (offset: ClockOffset | undefined) =>
	offset ? { endClockOffsetMs: offset.offsetMs, endClockOffsetMeasuredAt: offset.measuredAt } : {};

/** 运行是否已被取消；强制取消时 always 节点也不再执行（docs/SEMANTICS.md §3.4）。 */
export const cancelling = (run: RunRow) => run.cancelRequestedAt !== null;
export const forced = (run: RunRow) => run.cancelForcedAt !== null;

/**
 * 链上一个节点还能不能照常执行（docs/SEMANTICS.md §3.2、§3.4、§4.1）：**取消优先于停止、停止优先于跳过**，只在这里判断。
 * - `cancelled`：运行已被取消，普通节点不再执行；强制取消时 always 节点也不再执行；
 * - `stopped`：所在的链实例已被停止子流程节点停止，普通节点不再执行（always 节点照常）；
 * - `skipped`：链上已有节点最终失败（`chainFailed`），普通节点跳过（always 节点照常）；
 * - undefined：照常执行。
 * `node` 不在计划里（升级前的版本）时按普通节点算。
 */
export function dispositionOf(
	run: RunRow,
	chain: ChainRow,
	node: StoredNode | undefined,
	chainFailed = false,
): "cancelled" | "stopped" | "skipped" | undefined {
	if (cancelledFor(run, node)) return "cancelled";
	if (stoppedFor(chain, node)) return "stopped";
	if (chainFailed && (!node || !isAlways(node))) return "skipped";
	return undefined;
}

/**
 * 只问取消（不管停止、跳过）：运行取消后这个节点还能不能执行，普通取消时只有 always 节点照常执行。取消一个运行时挑出要取消的
 * 任务用（Engine 的 `#cancelChain`）；要在几种处置里定一种时用 {@link dispositionOf}。
 */
export const cancelledFor = (run: RunRow, node: StoredNode | undefined) =>
	cancelling(run) && (forced(run) || !node || !isAlways(node));

/**
 * 只问停止（不管取消、跳过）：链实例是否已被停止子流程节点停止，always 节点照常执行。停止一个链实例时挑出要停止的任务用
 * （Engine 的 `#stopChain`）；要在几种处置里定一种时用 {@link dispositionOf}。
 */
export const stoppedFor = (chain: ChainRow, node: StoredNode | undefined) =>
	chain.stopTaskId !== null && (!node || !isAlways(node));

/** 任务结束时写下的终态（{@link endTask}）。 */
export type TaskEnd =
	| { status: "success"; outputs: Record<string, unknown>; endOffset?: ClockOffset }
	| {
			status: "failed";
			kind: ErrorKind;
			message: string;
			location?: string | undefined;
			endOffset?: ClockOffset;
	  }
	| { status: "cancelled" | "stopped"; message?: string; endOffset?: ClockOffset };

/**
 * 写下一个已有任务的终态：已有任务（排过队、在 Agent 上执行过、或者内置节点已经开始的）的终态只经这里写（结束时间取这一步的时刻）。
 * 还没开始的节点直接记成终态是 Engine 的 `#insertEnded`。
 */
export async function endTask(step: Step, taskId: string, end: TaskEnd): Promise<void> {
	const ended = { endedAt: step.now, ...endClockOffset(end.endOffset) };
	const fields =
		end.status === "success"
			? { status: end.status, outputs: end.outputs }
			: end.status === "failed"
				? {
						status: end.status,
						errorKind: end.kind,
						errorMessage: end.message,
						errorLocation: end.location || null,
					}
				: {
						status: end.status,
						...(end.message === undefined ? {} : { errorMessage: end.message }),
					};
	await step.tx
		.update(tasks)
		.set({ ...fields, ...ended })
		.where(eq(tasks.id, taskId));
}

/** 链上第一次执行一个节点时任务行的公共字段（attempt 1）。 */
export const firstAttempt = (run: RunRow, chain: ChainRow, nodeId: string, now: Date) => ({
	id: taskId(chain.id, nodeId, 1),
	runId: run.id,
	projectId: run.projectId,
	chainInstanceId: chain.id,
	nodeId,
	attempt: 1,
	queuedAt: now,
});

/** 一组 Agent（按项目 + 名字去重）：一步里涉及、提交后要尝试派发的。 */
export class AgentSet implements Iterable<AgentRef> {
	readonly #agents = new Map<string, AgentRef>();

	add(agent: AgentRef): void {
		this.#agents.set(agentKey(agent), agent);
	}

	[Symbol.iterator](): Iterator<AgentRef> {
		return this.#agents.values();
	}
}

/** 任务派给的那台 Agent（项目 + 名字）；还没指定 Agent 的（非包节点）是 undefined。 */
export const taskAgent = (task: {
	projectId: ProjectId;
	agentName: string | null;
}): AgentRef | undefined =>
	task.agentName === null ? undefined : { project: task.projectId, name: task.agentName };

/** 任务是不是派给这台 Agent 的（Agent 上报日志、进度、动作、通知时核对归属）。 */
export const isTaskOf = (
	task: { projectId: ProjectId; agentName: string | null },
	agent: AgentRef,
): boolean => task.projectId === agent.project && task.agentName === agent.name;

/** 派给这台 Agent 的任务。 */
export const tasksOf = (agent: AgentRef): SQL | undefined =>
	and(eq(tasks.projectId, agent.project), eq(tasks.agentName, agent.name));

/**
 * 周期扫描在拿引擎的锁之前先在锁外看一眼：没有满足条件的任务时不占用锁。
 * 锁内仍要重新查询（锁外看到的可能已经过时）。
 */
export async function anyTask(db: Db, where: SQL | undefined): Promise<boolean> {
	const [row] = await db.select({ id: tasks.id }).from(tasks).where(where).limit(1);
	return row !== undefined;
}
