import { UTF8_CHUNK_UNITS } from "@sfly/schema";
import { describe, expect, it, vi } from "vitest";
import {
	InputsTooLargeError,
	ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "../src/index.js";

// 输入超过限制时的行为。

/** 限制。 */
const SMALL_BUDGET = 1_024;
/** 超过限制很多的个数。 */
const LARGE_COUNT = 10 * SMALL_BUDGET;
/** 引用的个数。 */
const MANY_REFERENCES = 5 * SMALL_BUDGET;
/** 较长的值的长度。 */
const LARGE_VALUE = 100 * SMALL_BUDGET;
/** 允许的误差。 */
const SLACK = 16;

const REF = "${{params.a}}";
const scopeOf = (params: Record<string, unknown>): ResolveScope => ({
	params,
	earlierOutputs: new Map(),
});

type Kind = "embeddedLong" | "embeddedShort" | "array" | "object" | "wholeList" | "wholeText";

/** 生成一个超过限制的输入，和它的参数。 */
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
 * 包装内置方法并记录调用，返回恢复函数。不用 vi.spyOn：它自己也会用到被包装的方法。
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

describe("输入超过限制时被拒绝", () => {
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
		// 结果与输入的大小无关。
		expect(probes.reduce((n, size) => n + size, 0)).toBeLessThanOrEqual(SLACK);
		expect(pushed).toBeLessThanOrEqual(SLACK);
		expect(longest).toBeLessThanOrEqual(SMALL_BUDGET);
	});
});

describe("输入在限制之内时", () => {
	it("回调的调用次数和统计与预期一致", () => {
		const inputs = { a: [1, 2, 3], b: { c: `x${REF}` }, d: [], e: {}, f: `${REF}${REF}` };
		const sizes: number[] = [];
		const budget = new ResolveBudget(SMALL_BUDGET, { onAllocate: (size) => sizes.push(size) });
		resolveInputs(inputs, scopeOf({ a: "v" }), budget);
		// 与输入的结构对应。
		expect(sizes).toHaveLength(7);
		expect(sizes.reduce((n, s) => n + s, 0)).toBeLessThanOrEqual(budget.used);
	});
});

describe("每个容器的统计恰好一次", () => {
	/** 期望值：按先序遍历。 */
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
