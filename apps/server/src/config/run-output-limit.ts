import { byteLimitBytesFromMb, isByteLimit } from "./byte-limit.js";

/** 运行节点结果记账的上限不合格的说明。 */
export const runOutputLimitMessage = (source: string): string => `${source} 的值无效`;

const MIN_RUN_NODE_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;

/** 运行节点结果记账的上限是否合格。 */
export const isRunOutputLimit = (value: unknown): value is number =>
	isByteLimit(value) && value >= MIN_RUN_NODE_OUTPUT_LIMIT_BYTES;

/** 读取环境变量 `name` 里的运行节点结果记账上限；没设置时是 undefined；不合格时抛出。 */
export function runOutputLimitBytesFromMb(
	name: string,
	raw: string | undefined,
): number | undefined {
	let bytes: number | undefined;
	try {
		bytes = byteLimitBytesFromMb(name, "运行节点结果总量的上限", raw);
	} catch {
		throw new Error(runOutputLimitMessage(name));
	}
	if (bytes !== undefined && !isRunOutputLimit(bytes)) throw new Error(runOutputLimitMessage(name));
	return bytes;
}
