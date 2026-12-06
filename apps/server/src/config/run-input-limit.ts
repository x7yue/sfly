import { MAX_SERVER_MESSAGE_BYTES } from "@sfly/schema";
import { byteLimitBytesFromMb, isByteLimit } from "./byte-limit.js";

/** 运行节点输入总量上限不合格的说明：只写是哪一项，不回显填的值。 */
export const runInputLimitMessage = (source: string): string => `${source} 的值无效`;

/** 运行节点输入总量上限的最小值。 */
const MIN_RUN_NODE_INPUT_LIMIT_BYTES = MAX_SERVER_MESSAGE_BYTES;

/** 运行节点输入总量的上限合不合格（字节）。 */
export const isRunInputLimit = (value: unknown): value is number =>
	isByteLimit(value) && value >= MIN_RUN_NODE_INPUT_LIMIT_BYTES;

/** 把环境变量 `name` 的原文（MB，可以带小数）换算成字节；没设置时是 undefined；不合格时抛出。 */
export function runInputLimitBytesFromMb(
	name: string,
	raw: string | undefined,
): number | undefined {
	let bytes: number | undefined;
	try {
		bytes = byteLimitBytesFromMb(name, "运行节点输入总量的上限", raw);
	} catch {
		throw new Error(runInputLimitMessage(name));
	}
	if (bytes !== undefined && !isRunInputLimit(bytes)) throw new Error(runInputLimitMessage(name));
	return bytes;
}
