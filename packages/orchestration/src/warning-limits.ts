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

/** 一段文字的标记（比较新旧警告时用）。 */
export type Fingerprint = readonly [number, number];

/** 测试用：处理过的名字的总长度。 */
export const fingerprintWork = { chars: 0 };

export function fingerprintOf(text: string): Fingerprint {
	fingerprintWork.chars += text.length;
	let a = 0x811c9dc5;
	let b = 0x9e3779b9;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		a = Math.imul(a ^ unit, 0x01000193);
		b = Math.imul(b ^ unit, 0x85ebca6b);
		b ^= b >>> 15;
	}
	return [a >>> 0, (b ^ text.length) >>> 0];
}

/** 把两个标记合在一起。 */
export const addFingerprints = (x: Fingerprint, y: Fingerprint): Fingerprint => [
	(x[0] + y[0]) >>> 0,
	(x[1] + y[1]) >>> 0,
];

export const NO_FINGERPRINT: Fingerprint = [0, 0];

const hexOf = ([x, y]: Fingerprint): string => `${x.toString(16)}.${y.toString(16)}`;

// 被截断显示的名字的完整形式的标记：比较新旧警告时用，两个只在被截掉的部分不同的名字不会当成同一个。
const FULL_NAME = new WeakMap<object, string>();

// 声明里的名字的标记，按名字所在的声明记下。
const DECLARED_PRINTS = new WeakMap<object, Map<number, string>>();

/** 登记这条警告里（被截断显示的）完整名字；名字是声明里的一项时传 `source`（那一项所在的对象和位置）。 */
export function setFullName<T extends object>(
	w: T,
	name: string,
	source?: { owner: object; index: number },
): T {
	let print: string | undefined;
	if (source) {
		let known = DECLARED_PRINTS.get(source.owner);
		if (!known) {
			known = new Map();
			DECLARED_PRINTS.set(source.owner, known);
		}
		print = known.get(source.index);
		if (print === undefined) {
			print = hexOf(fingerprintOf(name));
			known.set(source.index, print);
		}
	} else {
		print = hexOf(fingerprintOf(name));
	}
	FULL_NAME.set(w, print);
	return w;
}

/** {@link setFullName} 登记的完整名字的标记；没登记的是 undefined。 */
export const fullNameOf = (w: object): string | undefined => FULL_NAME.get(w);

// 警告里输入名的标记：比较新旧警告时用。
const INPUT_PRINT = new WeakMap<object, string>();

/** 登记这条警告里 `input` 字段的标记。 */
export function setInputPrint<T extends object>(w: T, print: string): T {
	INPUT_PRINT.set(w, print);
	return w;
}

/** 一个名字的标记。 */
export const printTextOf = (name: string): string => hexOf(fingerprintOf(name));

// 合并后的那一条所代表的各条警告的标记。
const REPRESENTED_PRINTS = new WeakMap<object, Fingerprint>();

/** 一条警告所代表的警告的标记：合并后的那一条是被它代表的各条的，其他的是它自己的（不含节点和种类：同一组里都一样）。 */
export function printOf(w: {
	input?: string | undefined;
	target?: string | undefined;
}): Fingerprint {
	return (
		REPRESENTED_PRINTS.get(w) ??
		fingerprintOf(
			JSON.stringify([
				INPUT_PRINT.get(w) ?? w.input ?? null,
				fullNameOf(w) ?? null,
				w.target ?? null,
			]),
		)
	);
}

/** 登记这条警告所代表的警告的标记。 */
export function setPrint<T extends object>(w: T, print: Fingerprint): T {
	REPRESENTED_PRINTS.set(w, print);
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
