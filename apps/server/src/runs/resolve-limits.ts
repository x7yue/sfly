import { ResolveBudget } from "@sfly/orchestration";

export const TRIGGER_RESOLVE_TOTAL_BYTES = 16 * 1024 * 1024;

/** 一次触发用的解析设置：`make` 给了就用它（测试），否则用默认的。 */
export function triggerBudget(make?: () => ResolveBudget): ResolveBudget {
	return make?.() ?? new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES);
}
