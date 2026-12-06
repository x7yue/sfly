/** 一份 JSON 数据序列化后的字节数，按 `JSON.stringify` 的规则算，不构造字符串。 */

import { type BoundedBytes, boundedBytes, UTF8_CHUNK_UNITS, utf8Length } from "./utf8-bytes.js";

/** 一次扫描的结果：`complete` 为 false 时 `bytes` 是真实字节数的下界。 */
export interface JsonSize {
	bytes: number;
	complete: boolean;
}

/** 一份扫描额度，可以被多次扫描共用。 */
export class DiagnosticBudget {
	readonly total: number;
	#remaining: number;
	#nodes = 0;
	#units = 0;

	constructor(total: number) {
		this.total = total;
		this.#remaining = total;
	}

	get remaining(): number {
		return this.#remaining;
	}

	/** 已经扣掉的额度。 */
	get spent(): number {
		return this.total - this.#remaining;
	}

	/** 扫描访问过的值的个数。 */
	get nodes(): number {
		return this.#nodes;
	}

	/** 字符串扫描实际读过的码元数（按块读，超过额度就停）。 */
	get unitsRead(): number {
		return this.#units;
	}

	get exhausted(): boolean {
		return this.#remaining <= 0;
	}

	/** 扣掉 n；放不下时返回 false，不扣。 */
	take(n: number): boolean {
		if (n > this.#remaining) return false;
		this.#remaining -= n;
		return true;
	}

	/** 额度用尽：之后的 {@link DiagnosticBudget.take} 都放不下。 */
	exhaust(): void {
		this.#remaining = 0;
	}

	visit(): void {
		this.#nodes++;
	}

	/** 记一次字符串扫描读过的码元数。 */
	read(units: number): void {
		this.#units += units;
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: 要找的就是需要转义的控制字符和代理码元
const ESCAPED = /["\\\u0000-\u001f\ud800-\udfff]/;

/** 一块字符串写成 JSON 之后的字节数（不含两个引号）；块的两端不落在代理对中间。 */
function chunkBytes(value: string): number {
	if (!ESCAPED.test(value)) return utf8Length(value);
	let bytes = 0;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code === 0x22 || code === 0x5c) bytes += 2;
		else if (code < 0x20)
			bytes += code === 8 || (code >= 9 && code <= 10) || code === 12 || code === 13 ? 2 : 6;
		else if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else bytes += 6;
		} else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
		else bytes += 3;
	}
	return bytes;
}

/**
 * 一个字符串写成 JSON 之后的字节数（含两个引号），按块数、超过 `max` 就停止。每个码元至少一个字节，
 * 所以码元数加 2 已经超过 `max` 的不读。
 */
export function jsonStringBytes(value: string, max: number): BoundedBytes {
	const counted = boundedBytes(value, max - 2, chunkBytes);
	return { ...counted, bytes: counted.bytes + 2 };
}

/**
 * `value` 的 `[from, to)` 段写成 JSON 之后的内容字节数（不含引号），按块数、超过 `max` 就停止。
 * 这一段的两端当作字符串的两端。
 */
export function jsonRangeBytes(value: string, from: number, to: number, max: number): BoundedBytes {
	const length = to - from;
	if (length <= 0) return { bytes: 0, units: 0, complete: true };
	if (length > max) return { bytes: length, units: 0, complete: false };
	let bytes = 0;
	let at = from;
	while (at < to) {
		let end = Math.min(to, at + UTF8_CHUNK_UNITS);
		if (end < to && isHighUnit(value.charCodeAt(end - 1)) && isLowUnit(value.charCodeAt(end)))
			end++;
		bytes += chunkBytes(value.slice(at, end));
		at = end;
		if (bytes > max) return { bytes, units: at - from, complete: false };
	}
	return { bytes, units: length, complete: true };
}

const isHighUnit = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowUnit = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

type Frame = { entries: Iterator<[string | undefined, unknown]>; first: boolean };

function* arrayEntries(value: readonly unknown[]): Generator<[undefined, unknown]> {
	for (let i = 0; i < value.length; i++) yield [undefined, value[i]];
}

function* objectEntries(value: object): Generator<[string, unknown]> {
	for (const key in value) {
		if (Object.hasOwn(value, key)) yield [key, (value as Record<string, unknown>)[key]];
	}
}

/** `JSON.stringify` 在对象里省略整个属性、在数组里写成 `null` 的值。 */
export const omittedInJson = (value: unknown): boolean =>
	value === undefined || typeof value === "function" || typeof value === "symbol";

/**
 * 不去复现 `JSON.stringify` 写法的值：bigint（stringify 会抛错）、带 `toJSON` 的对象（Date 等）、包装类型的对象。
 * 遇到它们按「不能量」处理：扫描停止，返回不完整的结果，调用方只能往拒绝的方向走。
 */
export function unmeasurableJson(value: unknown): boolean {
	if (typeof value === "bigint") return true;
	if (value === null || typeof value !== "object") return false;
	return (
		typeof (value as { toJSON?: unknown }).toJSON === "function" ||
		value instanceof Number ||
		value instanceof String ||
		value instanceof Boolean
	);
}

/**
 * 扫描 `value`，字节数记在 `budget` 上。额度不够时停止，返回已数到的下界。
 * 字符串按块数字节（见 utf8-bytes.ts）：累计超过剩余额度就停止，只记已数到的字节数作为下界。
 */
export function scanJson(value: unknown, budget: DiagnosticBudget): JsonSize {
	let bytes = 0;
	const stack: Frame[] = [];
	const stop = (): JsonSize => {
		budget.exhaust();
		return { bytes, complete: false };
	};
	const take = (n: number): boolean => {
		if (!budget.take(n)) return false;
		bytes += n;
		return true;
	};
	const text = (s: string): boolean => {
		const counted = jsonStringBytes(s, budget.remaining);
		budget.read(counted.units);
		if (!counted.complete) {
			bytes += counted.bytes;
			return false;
		}
		return take(counted.bytes);
	};
	/** 值本身；容器时压栈。返回 false 表示额度用完。 */
	const open = (v: unknown, inArray: boolean): boolean => {
		budget.visit();
		if (omittedInJson(v)) return inArray ? take(4) : true;
		if (v === null) return take(4);
		if (unmeasurableJson(v)) return false;
		switch (typeof v) {
			case "boolean":
				return take(v ? 4 : 5);
			case "number":
				return take(Number.isFinite(v) ? String(v).length : 4);
			case "string":
				return text(v);
			default: {
				const array = Array.isArray(v);
				if (!take(1)) return false;
				stack.push({
					entries: array ? arrayEntries(v as unknown[]) : objectEntries(v as object),
					first: true,
				});
				return true;
			}
		}
	};
	if (!open(value, true)) return stop();
	while (stack.length > 0) {
		const frame = stack[stack.length - 1] as Frame;
		const next = frame.entries.next();
		if (next.done) {
			stack.pop();
			if (!take(1)) return stop();
			continue;
		}
		const [key, child] = next.value;
		const inArray = key === undefined;
		// 对象里这样的属性整个省略（键、冒号、逗号都不写）。
		if (!inArray && omittedInJson(child)) {
			budget.visit();
			continue;
		}
		if (!frame.first && !take(1)) return stop();
		frame.first = false;
		if (!inArray && (!text(key as string) || !take(1))) return stop();
		if (!open(child, inArray)) return stop();
	}
	return { bytes, complete: true };
}

/** `value` 序列化后的字节数；超过 `stopAfter` 时停止，返回下界（`complete` 为 false）。 */
export function jsonBytes(value: unknown, stopAfter: number): JsonSize {
	return scanJson(value, new DiagnosticBudget(stopAfter));
}
