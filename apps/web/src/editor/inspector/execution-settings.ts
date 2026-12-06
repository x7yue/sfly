import { NODE_DEFAULTS, RETRYABLE_ERROR_KINDS } from "@sfly/orchestration";
import {
	NODE_RETRIES_MAX,
	NODE_TIMEOUT_MAX_SECONDS,
	QUEUE_TIMEOUT_MAX_SECONDS,
} from "@sfly/schema";

/** 包节点的执行设置：超时、重试次数、排队超时（取值范围和保存时的检查一致）。 */
export const SETTINGS = [
	{
		key: "timeout",
		label: "超时",
		min: 1,
		max: NODE_TIMEOUT_MAX_SECONDS,
		unit: "（秒）",
		placeholder: `${NODE_DEFAULTS.timeout}（默认，秒）`,
		help: "从任务开始运行时计时",
	},
	{
		key: "retries",
		label: "重试次数",
		min: 0,
		max: NODE_RETRIES_MAX,
		placeholder: `${NODE_DEFAULTS.retries}（默认）`,
		help: `只对 ${RETRYABLE_ERROR_KINDS.join(" / ")} 重试`,
	},
	{
		key: "queue_timeout",
		label: "排队超时",
		min: 1,
		max: QUEUE_TIMEOUT_MAX_SECONDS,
		unit: "（秒）",
		placeholder: `${NODE_DEFAULTS.queue_timeout}（默认，秒）`,
		help: "等待 Agent 空闲槽位的最长时间",
	},
] as const;

/** 输入的数超过这一项的上限时的错误提示，没超过时为 undefined。 */
export function settingBoundError(
	setting: { max?: number; unit?: string },
	n: number,
): string | undefined {
	if (setting.max === undefined || n <= setting.max) return undefined;
	return `不能超过 ${setting.max}${setting.unit ?? ""}`;
}
