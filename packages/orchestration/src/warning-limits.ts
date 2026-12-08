/**
 * 警告里的上限：
 * - 同一个节点（或注释框）上同一种警告，最多逐条列 {@link MAX_SAME_WARNINGS} 条，再多的合并成一条；
 * - 文字里嵌的名字最长 {@link NAME_MAX_CHARS} 个字符（写的值最长 {@link VALUE_MAX_CHARS}），超出的截断；
 * - 「声明的输入有……」最多列 {@link DECLARED_LISTED_MAX} 个名字。
 */

/** 同一个节点（或注释框）上同一种警告逐条列出的上限。超过的合并成一条，给出的位置是被合并的第一条的位置。 */
export const MAX_SAME_WARNINGS = 20;

/** 检查时同一个节点上同一种警告最多算到这么多条就不再往下算（够 {@link limitWarnings} 判断「超过了」）。 */
export const WARNING_GENERATION_LIMIT = MAX_SAME_WARNINGS + 2;

// 一条警告代表几条：合并后的那一条代表被合并的条数；检查时没有逐条生成的那几种警告（{@link WARNING_GENERATION_LIMIT}），
// 把没生成的条数记在最后生成的那一条上。不放进警告对象的字段里（接口返回的字段不变），同一个进程里比较新旧警告时用。
const REPRESENTED = new WeakMap<object, number>();

/** 一条警告代表几条：合并后的那一条是被合并的总条数，其他都是 1。对象被复制之后登记就没有了，按 1 条算。 */
export const mergedCount = (w: object): number => REPRESENTED.get(w) ?? 1;

/** 登记这条警告代表 `count` 条（合并时累加）。 */
export function setMergedCount<T extends object>(w: T, count: number): T {
	REPRESENTED.set(w, count);
	return w;
}

/** 警告文字里嵌的名字（节点 ID、名称、输入名、参数名……）最多保留的字符数。 */
export const NAME_MAX_CHARS = 80;

/** 警告文字里嵌的写的值（输入的常量）最多保留的字符数。 */
export const VALUE_MAX_CHARS = 200;

/** 「声明的输入有……」最多列出的名字个数。 */
export const DECLARED_LISTED_MAX = 30;

/** 截断：超过 `max` 个字符的保留前面 `max` 个，后面加「…」（不把一对代理项拆开）。 */
export function clipText(text: string, max: number): string {
	if (text.length <= max) return text;
	let end = max;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}…`;
}
