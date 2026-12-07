// 前面节点的输出：派发时给输入解析用的作用域。
import { referencedNodeIds } from "@sfly/orchestration";
import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { tasks } from "../db/schema.js";

export interface EarlierOutputs {
	/** 节点 ID → 输出；成功的节点才有，没有输出的是空对象。 */
	earlierOutputs: Map<string, Record<string, unknown>>;
	/** 节点 ID → 成功的任务 ID（只含读到的节点）。 */
	taskIds: Map<string, string>;
}

/**
 * `earlierIds` 里被 `inputs` 引用的、已成功的节点的输出。`missingAsNull`（always 节点）时，没有成功的节点按空输出处理，
 * 引用它的任何键得到 null（docs/SEMANTICS.md §2.4）。
 */
export async function loadEarlierOutputs(
	tx: Tx,
	chainInstanceId: string,
	earlierIds: readonly string[],
	inputs: Record<string, unknown>,
	missingAsNull: boolean,
): Promise<EarlierOutputs> {
	const referenced = referencedNodeIds(inputs);
	const nodeIds = earlierIds.filter((id) => referenced.has(id));
	const done = nodeIds.length
		? await tx
				.select({ id: tasks.id, nodeId: tasks.nodeId, outputs: tasks.outputs })
				.from(tasks)
				.where(
					and(
						eq(tasks.chainInstanceId, chainInstanceId),
						inArray(tasks.nodeId, [...nodeIds]),
						eq(tasks.status, "success"),
					),
				)
		: [];
	const earlierOutputs = new Map(done.map((d) => [d.nodeId, d.outputs ?? {}]));
	if (missingAsNull) {
		for (const id of nodeIds) if (!earlierOutputs.has(id)) earlierOutputs.set(id, {});
	}
	return { earlierOutputs, taskIds: new Map(done.map((d) => [d.nodeId, d.id])) };
}
