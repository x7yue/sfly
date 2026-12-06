import { describe, expect, it } from "vitest";
import {
	DiagnosticBudget,
	jsonBytes,
	jsonRangeBytes,
	jsonStringBytes,
	scanJson,
	UTF8_CHUNK_UNITS,
} from "../src/index.js";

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

// 整个值写成 JSON 之后的字节数：和 `JSON.stringify` 的真实结果逐项对照，包括写法特殊的值。

const real = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function withHole(): unknown[] {
	const array = [1, 0, 3];
	delete array[1];
	return array;
}

const VALUES: Array<[string, unknown]> = [
	["数组里的 undefined", [undefined]],
	["数组里的函数", [() => 1]],
	["数组里的 symbol", [Symbol("s")]],
	["数组里 undefined 夹着别的值", [1, undefined, "a", undefined]],
	["对象里的 undefined", { a: undefined }],
	["对象里的函数", { a: () => 1 }],
	["对象里的 symbol", { a: Symbol("s") }],
	["对象里的 undefined 在前、中、后", { a: undefined, b: 1, c: undefined, d: "x", e: undefined }],
	["全是被省略的属性", { a: undefined, b: () => 1, c: Symbol("s") }],
	["嵌套里的被省略的属性", { a: [{ b: undefined, c: [undefined, { d: undefined }] }], e: {} }],
	["数组里的空位", withHole()],
	["普通值", { a: [1, "x", null, true, false, 1.5, -0, { b: [] }], c: {} }],
	["不是有限数的数字", [Number.NaN, Number.POSITIVE_INFINITY, { a: Number.NEGATIVE_INFINITY }]],
];

describe("scanJson / jsonBytes", () => {
	it.each(VALUES)("%s：字节数和 JSON.stringify 一致", (_name, value) => {
		const counted = jsonBytes(value, Number.MAX_SAFE_INTEGER);
		expect(counted).toEqual({ bytes: real(value), complete: true });
	});

	it.each(VALUES)("%s：额度恰好等于字节数时完整，少 1 字节时不完整", (_name, value) => {
		const exact = real(value);
		expect(jsonBytes(value, exact)).toEqual({ bytes: exact, complete: true });
		expect(jsonBytes(value, exact - 1).complete).toBe(false);
	});

	it("扣掉的额度恰好是字节数（被省略的属性不多扣）", () => {
		for (const [, value] of VALUES) {
			const budget = new DiagnosticBudget(real(value));
			expect(scanJson(value, budget).complete).toBe(true);
			expect(budget.spent).toBe(real(value));
		}
	});

	it("bigint、带 toJSON 的对象、包装类型的对象不能量：不完整，不会放行", () => {
		const unmeasurable: unknown[] = [
			1n,
			[1n],
			{ a: 1n },
			new Date(0),
			[new Date(0)],
			{ a: new Date(0) },
			{ toJSON: () => "x" },
			{ a: { b: { toJSON: () => 1 } } },
			new Number(1),
			new String("s"),
			new Boolean(false),
			{ a: [new String("s")] },
		];
		for (const value of unmeasurable) {
			const counted = jsonBytes(value, Number.MAX_SAFE_INTEGER);
			expect(counted.complete, String(Object.prototype.toString.call(value))).toBe(false);
		}
	});

	it("名字叫 toJSON 但不是函数的属性是普通数据", () => {
		const value = { toJSON: "x", a: [{ toJSON: 1 }] };
		expect(jsonBytes(value, Number.MAX_SAFE_INTEGER)).toEqual({
			bytes: real(value),
			complete: true,
		});
	});

	it("混合各种值的随机对照", () => {
		let seed = 12345;
		const next = (): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const strings = ["", "a", 'q"\\\n', "中文", "😀", "\ud800", "x".repeat(50)];
		const leaf = (): unknown => {
			const pick = Math.floor(next() * 11);
			switch (pick) {
				case 0:
					return undefined;
				case 1:
					return () => 0;
				case 2:
					return Symbol("s");
				case 3:
					return null;
				case 4:
					return next() < 0.5;
				case 5:
					return Math.floor(next() * 1e6) / 100;
				case 6:
					return Number.NaN;
				default:
					return strings[Math.floor(next() * strings.length)];
			}
		};
		const build = (depth: number): unknown => {
			if (depth === 0 || next() < 0.25) return leaf();
			const size = Math.floor(next() * 5);
			if (next() < 0.5) return Array.from({ length: size }, () => build(depth - 1));
			const object: Record<string, unknown> = {};
			for (let i = 0; i < size; i++)
				object[`k${i}${strings[i % strings.length]}`] = build(depth - 1);
			return object;
		};
		for (let i = 0; i < 400; i++) {
			const value = [build(5)];
			const exact = real(value);
			expect(jsonBytes(value, exact), `第 ${i} 组`).toEqual({ bytes: exact, complete: true });
			expect(jsonBytes(value, exact - 1).complete, `第 ${i} 组`).toBe(false);
		}
	});
});
