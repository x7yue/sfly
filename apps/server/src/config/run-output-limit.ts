import { byteLimitBytesFromMb, isByteLimit } from "./byte-limit.js";

/** 运行节点结果总量上限不合格的说明：只写是哪一项，不回显填的值。 */
export const runOutputLimitMessage = (source: string): string => `${source} 的值无效`;

/** 运行节点结果总量上限的最小值。 */
const MIN_RUN_NODE_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;

/** 运行节点结果总量的上限合不合格（字节）。 */
export const isRunOutputLimit = (value: unknown): value is number =>
	isByteLimit(value) && value >= MIN_RUN_NODE_OUTPUT_LIMIT_BYTES;

/** 把环境变量 `name` 的原文（MB，可以带小数）换算成字节；没设置时是 undefined；不合格时抛出。 */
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
