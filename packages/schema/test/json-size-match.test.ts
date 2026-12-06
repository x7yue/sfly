import { describe, expect, it } from "vitest";
import { jsonRangeBytes, jsonStringBytes, UTF8_CHUNK_UNITS } from "../src/index.js";

// 字符串和字符串片段写成 JSON 之后的字节数：和 `JSON.stringify` 的真实结果对照。

const bytesOf = (text: string): number => Buffer.byteLength(text);
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

const SAMPLES = [
	"",
	"a",
	"abc",
	'say "hi"\n\t\\',
	"\u0000\u001f\u007f",
	"中文字符",
	"😀",
	"\ud800",
	"\udc00",
	"\ud800a",
	"a\udc00",
	"\udc00\ud800",
	"a".repeat(UTF8_CHUNK_UNITS - 1) + "😀",
	"a".repeat(UTF8_CHUNK_UNITS) + "😀",
	"😀".repeat(UTF8_CHUNK_UNITS),
];

describe("jsonStringBytes", () => {
	it.each(
		SAMPLES.map((s, i) => [i, s] as const),
	)("样本 %i 的字节数和 JSON.stringify 一致", (_i, text) => {
		const counted = jsonStringBytes(text, NO_LIMIT);
		expect(counted.complete).toBe(true);
		expect(counted.bytes).toBe(bytesOf(JSON.stringify(text)));
	});

	it("超过额度时停止，返回的是大于额度的下界", () => {
		const text = "a".repeat(UTF8_CHUNK_UNITS * 3);
		const counted = jsonStringBytes(text, UTF8_CHUNK_UNITS);
		expect(counted.complete).toBe(false);
		expect(counted.bytes).toBeGreaterThan(UTF8_CHUNK_UNITS);
		expect(counted.units).toBeLessThan(text.length);
	});
});

describe("jsonRangeBytes", () => {
	it("整段等于去掉两个引号的 JSON 字节数", () => {
		for (const text of SAMPLES) {
			const counted = jsonRangeBytes(text, 0, text.length, NO_LIMIT);
			expect(counted.complete).toBe(true);
			expect(counted.bytes).toBe(bytesOf(JSON.stringify(text)) - 2);
		}
	});

	it("区间的两端当作字符串的两端：和单独取出这一段的结果一致", () => {
		const expectSame = (text: string, from: number, to: number): void => {
			const counted = jsonRangeBytes(text, from, to, NO_LIMIT);
			expect(counted.bytes).toBe(bytesOf(JSON.stringify(text.slice(from, to))) - 2);
		};
		for (const text of SAMPLES.filter((s) => s.length < 20)) {
			for (let from = 0; from <= text.length; from++) {
				for (let to = from; to <= text.length; to++) expectSame(text, from, to);
			}
		}
		const long = "a".repeat(UTF8_CHUNK_UNITS - 1) + "😀".repeat(3) + "b";
		for (const from of [0, 1, UTF8_CHUNK_UNITS - 1, UTF8_CHUNK_UNITS, UTF8_CHUNK_UNITS + 1]) {
			for (const to of [
				UTF8_CHUNK_UNITS,
				UTF8_CHUNK_UNITS + 1,
				UTF8_CHUNK_UNITS + 2,
				long.length,
			]) {
				if (from <= to) expectSame(long, from, to);
			}
		}
	});

	it("空区间是 0 字节", () => {
		expect(jsonRangeBytes("abc", 2, 2, 0)).toEqual({ bytes: 0, units: 0, complete: true });
	});

	it("超过额度时停止", () => {
		const text = "a".repeat(UTF8_CHUNK_UNITS * 3);
		const counted = jsonRangeBytes(text, 0, text.length, UTF8_CHUNK_UNITS);
		expect(counted.complete).toBe(false);
		expect(counted.units).toBeLessThanOrEqual(text.length);
	});

	it("区间的长度超过额度时一个码元也不读", () => {
		const counted = jsonRangeBytes("a".repeat(100), 0, 100, 10);
		expect(counted).toMatchObject({ complete: false, units: 0 });
	});
});
