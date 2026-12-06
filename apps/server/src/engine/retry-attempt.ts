import { effectiveQueueTimeout, nodeNameWithId, queueTimeoutProblem } from "@sfly/orchestration";
import type { StoredNode } from "@sfly/schema";
import { type ErrorKind, tasks } from "../db/schema.js";
import type { PackageNode } from "./chain.js";
import { shouldRetry } from "./failures.js";
import { taskId } from "./ids.js";
import type { ChainRow, RunRow, Step, TaskRow } from "./step.js";

/**
 * 节点进入 queued 后最多排队多久（docs/SEMANTICS.md §3.3 queue_timeout，默认 10 分钟）。
 * 场景里写的值不合格时（升级前保存的版本里可能有，#559）用默认值：调用方先用 {@link queueTimeoutProblem} 拦下，
 * 这里保证算出的截止时间永远是有效的时间，不会因为一个写错的数字抛出 Invalid time value。
 */
export const queueTimeoutMs = (node: PackageNode) => effectiveQueueTimeout(node) * 1000;

/**
 * 失败的任务可重试且还有重试次数时，在同一个 Agent 上排队下一次尝试（attempt + 1），返回 true；否则返回 false。
 * 已被停止的链不再重试（docs/SEMANTICS.md §4.1 第 4 条）。排队超时不合格的节点（升级前保存的版本里可能有）第一次尝试就没有排上队，
 * 走不到这里；防御性地不为它重试。
 */
export async function queueRetry(
	step: Step,
	run: RunRow,
	chain: ChainRow,
	task: TaskRow,
	node: StoredNode,
	kind: ErrorKind,
	stopped: boolean,
): Promise<boolean> {
	if (
		stopped ||
		!task.agentName ||
		!shouldRetry(node, kind, task.attempt) ||
		(node.kind === "package" &&
			queueTimeoutProblem(nodeNameWithId(node), node.queue_timeout) !== undefined)
	) {
		return false;
	}
	const attempt = task.attempt + 1;
	await step.tx
		.insert(tasks)
		.values({
			id: taskId(chain.id, task.nodeId, attempt),
			runId: run.id,
			projectId: run.projectId,
			chainInstanceId: chain.id,
			nodeId: task.nodeId,
			attempt,
			agentName: task.agentName,
			status: "queued",
			queuedAt: step.now,
			queueExpiresAt:
				node.kind === "package" ? new Date(step.now.getTime() + queueTimeoutMs(node)) : null,
		})
		.onConflictDoNothing();
	step.touchedAgents.add({ project: run.projectId, name: task.agentName });
	return true;
}
