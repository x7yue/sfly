import { describe, expect, it } from "vitest";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InputsTooLargeError,
	ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "../src/index.js";

// 输入表达式的长度限制：边界两侧的行为。

const LIMIT = 1_000;
const BIG = 1 << 28;
const scopeOf = (params: Record<string, unknown> = {}): ResolveScope => ({
	params,
	earlierOutputs: new Map(),
});

/** 辅助函数：期望值。 */
function textLength(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (value === null || typeof value !== "object") return 0;
	let total = 0;
	for (const [key, child] of Object.entries(value)) {
		total += (Array.isArray(value) ? 0 : key.length) + textLength(child);
	}
	return total;
}

type Shape = (leaf: number) => Record<string, unknown>;

const SHAPES: Array<[string, Shape]> = [
	["输入（一）", (leaf) => ({ a: [...Array.from({ length: 20 }, () => "ab"), "x".repeat(leaf)] })],
	["输入（二）", (leaf) => ({ a: "x".repeat(leaf) })],
	[
		"输入（三）",
		(leaf) => ({
			...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, 1])),
			[`z${"z".repeat(leaf)}`]: 1,
		}),
	],
	[
		"输入（四）",
		(leaf) => {
			let value: unknown = "x".repeat(leaf);
			for (let i = 0; i < 50; i++) value = { a: value };
			return value as Record<string, unknown>;
		},
	],
	["输入（五）", (leaf) => ({ a: [...Array.from({ length: 100 }, () => "x"), "y".repeat(leaf)] })],
];

/** 按形状生成指定长度的输入。 */
function sized(shape: Shape, total: number): Record<string, unknown> {
	const base = textLength(shape(0));
	return shape(total - base);
}

describe.each(SHAPES)("%s", (_name, shape) => {
	it("边界两侧的行为", () => {
		const exact = sized(shape, LIMIT);
		expect(textLength(exact)).toBe(LIMIT);
		const pass = new ResolveBudget(BIG, { templateLimit: LIMIT });
		resolveInputs(exact, scopeOf(), pass);
		expect(pass.templateChars).toBe(LIMIT);

		const over = sized(shape, LIMIT + 1);
		const budget = new ResolveBudget(BIG, { templateLimit: LIMIT });
		let thrown: unknown;
		try {
			resolveInputs(over, scopeOf(), budget);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InputsTooLargeError);
		expect((thrown as InputsTooLargeError).reason).toBe("template");
		expect(budget.templateChars).toBeLessThanOrEqual(LIMIT);
		expect(budget.visited).toBeLessThanOrEqual(pass.visited);
	});
});

describe("一组混合输入", () => {
	const HIGH = "\ud800";
	const LOW = "\udc00";
	const dense = (n: number) => {
		const value = LOW + HIGH;
		let template = HIGH;
		for (let i = 0; i < n; i++) {
			template += "${{params.a}}";
			if (i < n - 1) template += value;
		}
		return template + LOW;
	};
	const extraFor = (limit: number) => {
		const n = Math.floor((limit - 1) / 15);
		const budget = new ResolveBudget(BIG, { templateLimit: limit });
		const result = resolveInputs({ k: dense(n) }, scopeOf({ a: LOW + HIGH }), budget);
		return {
			extra: budget.used - Buffer.byteLength(JSON.stringify(result)),
			real: Buffer.byteLength(JSON.stringify(result)),
			used: budget.used,
			n,
		};
	};
	const bound = (limit: number) => 8 * Math.floor((2 * limit) / 15);

	it("结果与预期一致", () => {
		const { extra, real, used, n } = extraFor(INPUT_TEMPLATE_MAX_CHARS);
		expect(extra).toBeLessThanOrEqual(bound(INPUT_TEMPLATE_MAX_CHARS));
		expect(extra).toBeGreaterThanOrEqual(16 * n);
		expect(real).toBeGreaterThanOrEqual(used / 3);
	});

	it("限制改变后结果与预期不同", () => {
		const { extra } = extraFor(2 * INPUT_TEMPLATE_MAX_CHARS);
		expect(extra).toBeGreaterThan(bound(INPUT_TEMPLATE_MAX_CHARS));
	});
});

describe("较长的输入", () => {
	it("超过限制时被拒绝", () => {
		const huge = "x".repeat(50_000_000);
		const budget = new ResolveBudget(BIG);
		expect(() => resolveInputs({ a: huge }, scopeOf(), budget)).toThrow(InputsTooLargeError);
		expect(budget.visited).toBeLessThanOrEqual(3);
		expect(budget.measured).toBeLessThanOrEqual(3);
		expect(budget.templateChars).toBeLessThanOrEqual(INPUT_TEMPLATE_MAX_CHARS);
	});
});

describe("同一个入口多次调用", () => {
	it("每次调用独立判断，失败之后的调用同样失败", () => {
		const budget = new ResolveBudget(BIG, { templateLimit: LIMIT });
		resolveInputs({ a: "x".repeat(600) }, scopeOf(), budget);
		expect(budget.templateChars).toBe(601);
		resolveInputs({ a: "x".repeat(600) }, scopeOf(), budget);
		expect(budget.templateChars).toBe(601);

		expect(() => resolveInputs({ a: "x".repeat(2 * LIMIT) }, scopeOf(), budget)).toThrow(
			InputsTooLargeError,
		);
		const visited = budget.visited;
		expect(() => resolveInputs({ a: "x".repeat(10) }, scopeOf(), budget)).toThrow(
			InputsTooLargeError,
		);
		expect(budget.templateChars).toBe(0);
		expect(budget.visited).toBe(visited);
	});
});
