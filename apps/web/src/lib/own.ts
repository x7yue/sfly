/**
 * 按成员起的名字当键（参数名、包名、输入键、节点 ID）读写的表（#714）。这类键可以是 `constructor`、`toString`、`__proto__`：
 * 直接写 `record[key]` 会读到原型上的函数，`record[key] = v` 在 `__proto__` 上会改掉原型而不是存一个值。
 * 一律经这里：读用 {@link own}（没有自有键就是 `undefined`），写用 {@link withOwn}、{@link setOwn}，新建用 {@link table}（没有原型）。
 */

/** 自有键的值；没有这个自有键时是 `undefined`（不会读到原型上的同名属性）。 */
export const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined;

/** 一张没有原型的空表。 */
export const table = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** 在表上存一个自有键（`__proto__` 也是普通的键）。 */
export function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(record, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

/** 复制一张表（没有原型），可以去掉一个键。 */
export function copyTable<T>(
	record: Readonly<Record<string, T>>,
	without?: string,
): Record<string, T> {
	const copy = table<T>();
	for (const key of Object.keys(record)) {
		if (key !== without) setOwn(copy, key, record[key] as T);
	}
	return copy;
}

/** 复制一张表，存进一个键。 */
export function withOwn<T>(
	record: Readonly<Record<string, T>>,
	key: string,
	value: T,
): Record<string, T> {
	const copy = copyTable(record);
	setOwn(copy, key, value);
	return copy;
}

/** 从键值对建一张没有原型的表（`Object.fromEntries` 的替代）。 */
export function tableFrom<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
	const result = table<T>();
	for (const [key, value] of entries) setOwn(result, key, value);
	return result;
}
