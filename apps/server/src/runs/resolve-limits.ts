import { ResolveBudget } from "@sfly/orchestration";

/** 一次触发、一次预检里，全部解析输入共用的大小上限（字节）。 */
export const TRIGGER_RESOLVE_TOTAL_BYTES = 16 * 1024 * 1024;

/** 一次触发用的预算：`make` 给了就用它（测试），否则按上面的上限。 */
export function triggerBudget(make?: () => ResolveBudget): ResolveBudget {
	return make?.() ?? new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES);
}
