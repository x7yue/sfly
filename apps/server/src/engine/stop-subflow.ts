import { eq } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { chainInstances } from "../db/schema.js";
import type { ChainRow, RunRow } from "./step.js";

/**
 * 停止子流程节点的输出（docs/SEMANTICS.md §4.1 第 5 条）：子流程的最终结果 success | failed，未触发时为 null。
 * 运行被取消时子流程以 cancelled 结束，它没有成功完成，输出 failed。
 */
export const stopOutputs = (status: ChainRow["status"] | null) => ({
	status: status === null ? null : status === "success" ? "success" : "failed",
});

/** 链实例 root 和它直接或间接触发的子流程实例（chains 是同一次运行的全部链实例），按深度排列。 */
export function subtree(chains: ChainRow[], root: ChainRow): ChainRow[] {
	const out = [root];
	for (let i = 0; i < out.length; i++) {
		const parent = out[i];
		out.push(...chains.filter((c) => c.parentChainInstanceId === parent?.id));
	}
	return out;
}

/** 链实例和它的各级上级链实例（chains 是同一次运行的全部链实例）。 */
export function ancestry(chains: ChainRow[], chain: ChainRow): ChainRow[] {
	const out: ChainRow[] = [];
	for (let c: ChainRow | undefined = chain; c; ) {
		const current: ChainRow = c;
		out.push(current);
		c = chains.find((p) => p.id === current.parentChainInstanceId);
	}
	return out;
}

/**
 * 停止子流程节点等待的子流程（子流程入口 ID 为 subflow 的实例和它的各级下级实例）是否都已结束：
 * 都结束时返回该子流程的最终状态，否则 undefined。
 */
export async function stopResult(
	tx: Tx,
	run: RunRow,
	subflow: string | undefined,
): Promise<ChainRow["status"] | undefined> {
	const chains = await tx.select().from(chainInstances).where(eq(chainInstances.runId, run.id));
	const target = chains.find((c) => c.chainId === subflow);
	if (!target) throw new Error(`run ${run.id}: stopped subflow ${subflow} has no instance`);
	if (subtree(chains, target).some((c) => c.status === "running")) return undefined;
	return target.status;
}
