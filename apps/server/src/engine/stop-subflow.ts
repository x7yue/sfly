import type { RunChains } from "./run-chains.js";
import type { ChainRow, RunRow } from "./step.js";

/**
 * 停止子流程节点的输出（docs/SEMANTICS.md §4.1 第 5 条）：子流程的最终结果 success | failed，未触发时为 null。
 * 运行被取消时子流程以 cancelled 结束，它没有成功完成，输出 failed。
 */
export const stopOutputs = (status: ChainRow["status"] | null) => ({
	status: status === null ? null : status === "success" ? "success" : "failed",
});

/**
 * 停止子流程节点等待的子流程（子流程入口 ID 为 subflow 的实例和它的各级下级实例）是否都已结束：
 * 都结束时返回该子流程的最终状态，否则 undefined。
 */
export function stopResult(
	chains: RunChains,
	run: RunRow,
	subflow: string | undefined,
): ChainRow["status"] | undefined {
	const target = subflow === undefined ? undefined : chains.byChainId(subflow);
	if (!target) throw new Error(`run ${run.id}: stopped subflow ${subflow} has no instance`);
	if (chains.runningIn(target.id) > 0) return undefined;
	return target.status;
}
