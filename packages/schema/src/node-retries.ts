import { valueText } from "./value-text.js";

/** 节点重试次数的取值范围。 */
export const NODE_RETRIES_MAX = 100;

/** 是不是合格的重试次数。 */
export const isNodeRetries = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= NODE_RETRIES_MAX;

/** 重试次数不合格的说明；`label` 是节点，`actual` 是写的值。 */
export const nodeRetriesMessage = (label: string, actual: unknown): string =>
	`节点 ${label}：retries 必须是 0 到 ${NODE_RETRIES_MAX} 之间的整数，实际是 ${valueText(actual)}`;
