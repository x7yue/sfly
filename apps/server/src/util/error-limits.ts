/**
 * 错误响应的大小上限（#1232）：请求校验失败时 zod 的 issues 可能有几万条、单条 message 也可能极长
 * （例如 `Unrecognized keys: "k0", "k1", …`），原样放进 message 和 details 会让响应涨到几十 MB、拼字符串和
 * 序列化还占住事件循环。这里统一截断输出（不改校验本身、不改 details 的数组形状和字段）：
 *
 * - `message` 最多 {@link ERROR_MESSAGE_LIMIT} 个字符；问题列表超过 {@link ERROR_LIST_LIMIT} 条时只列前
 *   {@link ERROR_LIST_LIMIT} 条，message 里补上总数和「还有 X 条未列出」。
 * - `details` 里每个字符串最多 {@link DETAIL_STRING_LIMIT} 个字符，列表最多 {@link ERROR_LIST_LIMIT} 项，
 *   对象的键数、嵌套深度也有上限：序列化后的大小因此有界。
 */
const ERROR_MESSAGE_LIMIT = 2048;
export const ERROR_LIST_LIMIT = 10;
const DETAIL_STRING_LIMIT = 300;
const DETAIL_DEPTH_LIMIT = 8;
const DETAIL_OBJECT_KEYS_LIMIT = 32;

/** 超过 `limit` 个字符时截断，末尾留一个省略号；结果长度不超过 `limit`。 */
function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** details 的有界副本：只截断超限的部分，小的 details 原样保留（形状、字段都不变）。 */
export function boundDetailsValue(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return truncateText(value, DETAIL_STRING_LIMIT);
	if (value === null || typeof value !== "object") return value;
	if (depth >= DETAIL_DEPTH_LIMIT) return null;
	if (Array.isArray(value)) {
		return value.slice(0, ERROR_LIST_LIMIT).map((item) => boundDetailsValue(item, depth + 1));
	}
	const entries = Object.entries(value as Record<string, unknown>).slice(
		0,
		DETAIL_OBJECT_KEYS_LIMIT,
	);
	return Object.fromEntries(
		entries.map(([key, item]) => [
			truncateText(key, DETAIL_STRING_LIMIT),
			boundDetailsValue(item, depth + 1),
		]),
	);
}

/**
 * 按上限截断错误 message；`total` 是问题总数、`listed` 是已列出的条数：总数多于列出的条数时，末尾写明
 * 「（共 total 条，还有 total - listed 条未列出）」，连同说明不超过 {@link ERROR_MESSAGE_LIMIT} 个字符。
 */
export function boundErrorMessage(message: string, total: number, listed: number): string {
	if (total <= listed) return truncateText(message, ERROR_MESSAGE_LIMIT);
	const suffix = `（共 ${total} 条，还有 ${total - listed} 条未列出）`;
	return `${truncateText(message, ERROR_MESSAGE_LIMIT - suffix.length)}${suffix}`;
}

/** 问题列表的截断结果：`message` 是前几条的摘要加总数说明，`details` 是有界副本。 */
export interface BoundedList<T, D = T> {
	message: string;
	details: D[];
}

/**
 * 把问题列表截断成能放进错误响应的形状：`message` 只拼前 {@link ERROR_LIST_LIMIT} 条（`describe` 给出每条的文字），
 * 总数多于列出的条数时末尾写明「共 N 条，还有 X 条未列出」；`details` 也只留前几条（可选 `toDetail` 换形状），
 * 每项过 {@link boundDetailsValue}。原列表和传给它的条目内容都不改。
 */
export function boundList<T, D = T>(
	items: readonly T[],
	describe: (item: T) => string,
	toDetail?: (item: T) => D,
): BoundedList<T, D> {
	const shown = items.slice(0, ERROR_LIST_LIMIT);
	return {
		message: boundErrorMessage(shown.map(describe).join("; "), items.length, shown.length),
		details: shown.map(
			(item) => boundDetailsValue(toDetail ? toDetail(item) : (item as unknown as D)) as D,
		),
	};
}
