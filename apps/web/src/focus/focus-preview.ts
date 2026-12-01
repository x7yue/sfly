import type { RunFocusItem } from "@sfly/schema";

/** 只放得下几项的地方显示哪几项（{@link focusPreview}）。 */
export interface FocusPreview<T> {
	/** 显示的几项，按读数的顺序。 */
	shown: T[];
	/** 没显示的项数：「还有 N 个关注项」。 */
	more: number;
}

/** 有异常的项数（「N 项需要注意」）：读数区的标题行（`FocusTally`）和控制台运行块读数区的格数都按它数。 */
export const countAttention = (items: readonly Pick<RunFocusItem, "anomaly">[]): number =>
	items.filter((item) => item.anomaly !== null).length;

/**
 * 只放得下几项的地方（控制台的运行块）显示哪几项：取前 `limit` 项，其余只计数。`items` 是 `GET /runs/:id/focus` 的读数，
 * 由控制面排好：有异常的在最前，其余按作者的顺序。这里不再排，所以显示的前几项和概览的顺序一致。
 */
export function focusPreview<T>(items: readonly T[], limit: number): FocusPreview<T> {
	return { shown: items.slice(0, limit), more: Math.max(0, items.length - limit) };
}
