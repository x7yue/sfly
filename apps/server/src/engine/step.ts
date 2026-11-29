import type { ServerMessage } from "@sfly/proto";
import type { StoredNode } from "@sfly/schema";
import { and, eq, type SQL } from "drizzle-orm";
import type { AgentConnection } from "../agents/agent-hub.js";
import { type AgentRef, agentKey } from "../agents/agent-ref.js";
import type { Db, Tx } from "../db/database.js";
import { type chainInstances, type ErrorKind, type runs, tasks } from "../db/schema.js";
import type { PendingNotifications } from "../feishu/engine-notifications.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ChainPlan } from "./chain.js";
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
 * 引擎提供给辅助模块（租约 leases.ts、已移除节点 removed-nodes.ts）的链推进操作。
 * 调用方都已持有引擎的互斥锁，并在同一个 Step（事务）里完成迁移。
 */
export interface ChainDriver {
	/** 在锁内开一个事务处理事件（见 Engine.#event）。 */
	event<T>(handle: (step: Step) => Promise<T>): Promise<T>;
	/** 任务在执行计划里的位置。 */
	locate(tx: Tx, task: TaskRow): Promise<Located>;
	/** 从链上第 index 个节点开始推进。 */
	advance(step: Step, run: RunRow, chain: ChainRow, index: number): Promise<void>;
	/** 任务失败：按规则重试或推进链。 */
	failTask(step: Step, task: TaskRow, kind: ErrorKind, message: string): Promise<void>;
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
