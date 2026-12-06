import { and, eq, exists, ne } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { chainInstances, runs, tasks } from "../db/schema.js";

/**
 * 已结束运行里任务内容的重写（history-runs.ts）：只改状态不是 running 的运行的任务。
 * 这是对已有内容原样打码，不新增节点输入和结果，所以不占运行节点输入、结果的总量。
 */
export async function rewriteEndedTaskContent(
	tx: Tx,
	taskId: string,
	changed: Partial<typeof tasks.$inferInsert>,
): Promise<void> {
	await tx
		.update(tasks)
		.set(changed)
		.where(
			and(
				eq(tasks.id, taskId),
				exists(
					tx
						.select()
						.from(runs)
						.where(and(eq(runs.id, tasks.runId), ne(runs.status, "running"))),
				),
			),
		);
}

/** 已结束运行里链实例参数的重写（同上）。 */
export async function rewriteEndedChainParams(
	tx: Tx,
	chainInstanceId: string,
	params: Record<string, unknown>,
): Promise<void> {
	await tx
		.update(chainInstances)
		.set({ params })
		.where(
			and(
				eq(chainInstances.id, chainInstanceId),
				exists(
					tx
						.select()
						.from(runs)
						.where(and(eq(runs.id, chainInstances.runId), ne(runs.status, "running"))),
				),
			),
		);
}
