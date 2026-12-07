// 测试辅助：前面节点输出的作用域，结果应与产品代码一致。
import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../../src/db/database.js";
import { tasks } from "../../src/db/schema.js";

export interface ModelScope {
	earlierOutputs: Map<string, Record<string, unknown>>;
	taskIds: Map<string, string>;
}

/** 作为对照的作用域。 */
export async function modelEarlierOutputs(
	tx: Tx,
	chainInstanceId: string,
	earlierIds: readonly string[],
	missingAsNull: boolean,
): Promise<ModelScope> {
	const done = earlierIds.length
		? await tx
				.select({ id: tasks.id, nodeId: tasks.nodeId, outputs: tasks.outputs })
				.from(tasks)
				.where(
					and(
						eq(tasks.chainInstanceId, chainInstanceId),
						inArray(tasks.nodeId, [...earlierIds]),
						eq(tasks.status, "success"),
					),
				)
		: [];
	const earlierOutputs = new Map(done.map((d) => [d.nodeId, d.outputs ?? {}]));
	if (missingAsNull) {
		for (const id of earlierIds) if (!earlierOutputs.has(id)) earlierOutputs.set(id, {});
	}
	return { earlierOutputs, taskIds: new Map(done.map((d) => [d.nodeId, d.id])) };
}
