import { UTF8_CHUNK_UNITS } from "@sfly/schema";
import { describe, expect, it, vi } from "vitest";
import {
	InputsTooLargeError,
	ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "../src/index.js";

// 输入太大时在量的一遍就停：只数到够判断为止，不分配。

/** 预算。 */
const SMALL_BUDGET = 1_024;
/** 比预算大得多的个数。 */
const LARGE_COUNT = 10 * SMALL_BUDGET;
/** 一个引用的个数。 */
const MANY_REFERENCES = 5 * SMALL_BUDGET;
/** 一个很长的值的长度。 */
const LARGE_VALUE = 100 * SMALL_BUDGET;
/** 计数的余量。 */
const SLACK = 16;

const REF = "${{params.a}}";
const scopeOf = (params: Record<string, unknown>): ResolveScope => ({
	params,
	earlierOutputs: new Map(),
});

type Kind = "embeddedLong" | "embeddedShort" | "array" | "object" | "wholeList" | "wholeText";

/** 生成一个解析后超过预算的输入，和它的参数。 */
function makeInput(kind: Kind): {
	inputs: Record<string, unknown>;
	params: Record<string, unknown>;
} {
	switch (kind) {
		case "embeddedLong":
			return { inputs: { k: REF.repeat(MANY_REFERENCES) }, params: { a: "x".repeat(LARGE_VALUE) } };
		case "embeddedShort":
			return { inputs: { k: REF.repeat(MANY_REFERENCES) }, params: { a: "x" } };
		case "array":
			return { inputs: { k: Array.from({ length: LARGE_COUNT }, () => 1) }, params: {} };
		case "object":
			return {
				inputs: {
					k: Object.fromEntries(Array.from({ length: LARGE_COUNT }, (_, i) => [`k${i}`, 1])),
				},
				params: {},
			};
		case "wholeList":
			return { inputs: { k: REF }, params: { a: Array.from({ length: LARGE_COUNT }, () => 1) } };
		case "wholeText":
			return { inputs: { k: REF }, params: { a: "x".repeat(LARGE_VALUE) } };
	}
}

const KINDS: Kind[] = [
	"embeddedLong",
	"embeddedShort",
	"array",
	"object",
	"wholeList",
	"wholeText",
];

type Fn = (this: unknown, ...args: unknown[]) => unknown;

/**
 * 把内置方法换成会记长度的包装，返回恢复函数。不用 vi.spyOn：测试框架记录调用时自己也会用到数组方法，
 * 换掉它们会无限递归。包装里只用没被换掉的东西（Array.isArray、length、Function.prototype.apply）。
 */
function record(
	host: object,
	names: readonly string[],
	onCall: (result: unknown) => void,
): () => void {
	const table = host as Record<string, Fn>;
	const originals = new Map<string, Fn>();
	for (const name of names) {
		const original = table[name] as Fn;
		originals.set(name, original);
		table[name] = function (this: unknown, ...args: unknown[]) {
			const result = original.apply(this, args);
			onCall(result);
			return result;
		};
	}
	return () => {
		for (const [name, original] of originals) table[name] = original;
	};
}

describe("输入太大时在量的一遍就停", () => {
	it.each(KINDS)("%s", (kind) => {
		const { inputs, params } = makeInput(kind);
		const probes: number[] = [];
		const budget = new ResolveBudget(SMALL_BUDGET, { onAllocate: (size) => probes.push(size) });
		let longest = 0;
		let pushed = 0;
		const note = (result: unknown): void => {
			const length =
				Array.isArray(result) || typeof result === "string"
					? (result as { length: number }).length
					: 0;
			if (length > longest) longest = length;
		};
		const restores = [
			record(Object, ["keys", "entries", "values", "fromEntries"], note),
			record(Array, ["from"], note),
			record(
				Array.prototype,
				["map", "slice", "concat", "flat", "flatMap", "filter", "fill", "splice", "join"],
				note,
			),
			record(Array.prototype, ["push"], () => {
				pushed += 1;
			}),
		];

		let thrown: unknown;
		try {
			resolveInputs(inputs, scopeOf(params), budget);
		} catch (error) {
			thrown = error;
		} finally {
			for (const restore of restores.reverse()) restore();
		}

		expect(thrown).toBeInstanceOf(InputsTooLargeError);
		expect(budget.used).toBe(SMALL_BUDGET);
		expect(budget.measured).toBeLessThanOrEqual(SMALL_BUDGET + UTF8_CHUNK_UNITS);
		expect(budget.visited).toBeLessThanOrEqual(SMALL_BUDGET + SLACK);
		// 停之前只分配过外面那一层小容器，和输入多大无关。
		expect(probes.reduce((n, size) => n + size, 0)).toBeLessThanOrEqual(SLACK);
		expect(pushed).toBeLessThanOrEqual(SLACK);
		expect(longest).toBeLessThanOrEqual(SMALL_BUDGET);
	});
});

describe("预算够用时", () => {
	it("探针的累计不超过记账，调用次数和自己数的一致", () => {
		const inputs = { a: [1, 2, 3], b: { c: `x${REF}` }, d: [], e: {}, f: `${REF}${REF}` };
		const sizes: number[] = [];
		const budget = new ResolveBudget(SMALL_BUDGET, { onAllocate: (size) => sizes.push(size) });
		resolveInputs(inputs, scopeOf({ a: "v" }), budget);
		// 容器：根、a、b、d、e 各一次；内嵌引用的字符串：b.c、f 各一次。
		expect(sizes).toHaveLength(7);
		expect(sizes.reduce((n, s) => n + s, 0)).toBeLessThanOrEqual(budget.used);
	});
});

describe("每个容器恰好记一次账", () => {
	/** 自己数：先序，容器是框架字节（括号、逗号、键加冒号），叶子是 JSON 字节。 */
	function expectedCharges(value: unknown, out: number[]): void {
		if (value !== null && typeof value === "object") {
			const entries = Array.isArray(value)
				? value.map((v) => [undefined, v] as const)
				: Object.entries(value);
			let frame = 2 + Math.max(0, entries.length - 1);
			for (const [key] of entries)
				if (key !== undefined) frame += Buffer.byteLength(JSON.stringify(key)) + 1;
			out.push(frame);
			for (const [, child] of entries) expectedCharges(child, out);
		} else {
			out.push(Buffer.byteLength(JSON.stringify(value)));
		}
	}

	it("数组、对象、嵌套、空容器", () => {
		const inputs = { a: [1, 2, 3], b: { c: [{ d: "s" }], 键: null }, e: [], f: {} };
		const calls: number[] = [];
		const charge = vi.spyOn(ResolveBudget.prototype, "charge");
		const budget = new ResolveBudget(SMALL_BUDGET);
		resolveInputs(inputs, scopeOf({}), budget);
		for (const call of charge.mock.calls) calls.push(call[0]);
		charge.mockRestore();
		const expected: number[] = [];
		expectedCharges(inputs, expected);
		expect(calls).toEqual(expected);
		expect(calls.reduce((n, c) => n + c, 0)).toBe(budget.used);
	});
});
