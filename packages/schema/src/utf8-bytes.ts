/** 数字符串的 UTF-8 字节数，超过给定额度就停止。 */

/** 一次读的码元数。 */
export const UTF8_CHUNK_UNITS = 4096;

/** 一次有界计数的结果。 */
export interface BoundedBytes {
	/** 数到的字节数；`complete` 为 false 时是真实字节数的下界，且大于额度。 */
	bytes: number;
	/** 实际读过的码元数。 */
	units: number;
	/** 整个字符串都数完了（没有超过额度）。 */
	complete: boolean;
}

/** Node 的 `Buffer`（浏览器里没有：走下面自己数的那一支）。 */
const nodeBuffer = (globalThis as { Buffer?: { byteLength(value: string): number } }).Buffer;

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 一个字符串的 UTF-8 字节数（孤立代理项三个字节）。 */
export function utf8Length(value: string): number {
	if (nodeBuffer !== undefined) return nodeBuffer.byteLength(value);
	let bytes = 0;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (isHigh(code) && i + 1 < value.length && isLow(value.charCodeAt(i + 1))) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

/** 按块数 `value` 的字节数，`measure` 数一块；累计超过 `max` 时停止。 */
export function boundedBytes(
	value: string,
	max: number,
	measure: (chunk: string) => number,
): BoundedBytes {
	const length = value.length;
	if (length === 0) return { bytes: 0, units: 0, complete: true };
	if (length > max) return { bytes: length, units: 0, complete: false };
	let bytes = 0;
	let at = 0;
	while (at < length) {
		let end = Math.min(length, at + UTF8_CHUNK_UNITS);
		if (end < length && isHigh(value.charCodeAt(end - 1)) && isLow(value.charCodeAt(end))) end++;
		bytes += measure(at === 0 && end === length ? value : value.slice(at, end));
		at = end;
		if (bytes > max) return { bytes, units: at, complete: false };
	}
	return { bytes, units: at, complete: true };
}

/** `value` 的 UTF-8 字节数；超过 `max` 时停止，返回下界（`complete` 为 false）。 */
export function utf8BytesWithin(value: string, max: number): BoundedBytes {
	return boundedBytes(value, max, utf8Length);
}
