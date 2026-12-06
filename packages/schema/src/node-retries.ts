import { valueText } from "./value-text.js";

/**
 * 节点的重试次数（`retries`）的取值范围：0 到 {@link NODE_RETRIES_MAX} 之间的整数。保存、触发前的预检、派发都按它，说同一句话。
 * 每次重试是同一个节点的一次新尝试，次数没有上限时，一个节点可以在一次运行里留下任意多条尝试记录。
 */
export const NODE_RETRIES_MAX = 100;

/** 是不是合格的重试次数：0 到 {@link NODE_RETRIES_MAX} 之间的整数。 */
export const isNodeRetries = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= NODE_RETRIES_MAX;

/** 重试次数不合格的说明；`label` 是节点（`显示名称（节点 ID）`、节点 ID），`actual` 是写的值（{@link valueText}）。 */
export const nodeRetriesMessage = (label: string, actual: unknown): string =>
	`节点 ${label}：retries 必须是 0 到 ${NODE_RETRIES_MAX} 之间的整数，实际是 ${valueText(actual)}`;
