import { describe, expect, it } from "vitest";
import {
	INPUT_TEMPLATE_MAX_CHARS,
	InputsTooLargeError,
	ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "../src/index.js";

// 输入表达式的文字总长有上限：任何一次解析，成功或失败，处理过的表达式文字都不超过上限。

const LIMIT = 1_000;
const BIG = 1 << 28;
const scopeOf = (params: Record<string, unknown> = {}): ResolveScope => ({
	params,
	earlierOutputs: new Map(),
});

/** 自己数：键和字符串值的长度之和。 */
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
	[
		"很多个小字符串",
		(leaf) => ({ a: [...Array.from({ length: 20 }, () => "ab"), "x".repeat(leaf)] }),
	],
	["一个超大的字符串", (leaf) => ({ a: "x".repeat(leaf) })],
	[
		"很多个键",
		(leaf) => ({
			...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, 1])),
			[`z${"z".repeat(leaf)}`]: 1,
		}),
	],
	[
		"深嵌套",
		(leaf) => {
			let value: unknown = "x".repeat(leaf);
			for (let i = 0; i < 50; i++) value = { a: value };
			return value as Record<string, unknown>;
		},
	],
	[
		"数组里很多个短字符串",
		(leaf) => ({ a: [...Array.from({ length: 100 }, () => "x"), "y".repeat(leaf)] }),
	],
];

/** 让表达式文字总长恰为 `total`。 */
function sized(shape: Shape, total: number): Record<string, unknown> {
	const base = textLength(shape(0));
	return shape(total - base);
}

describe.each(SHAPES)("%s", (_name, shape) => {
	it("恰好等于上限通过，多一个字符被拒，被拒时处理过的文字不超过上限", () => {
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

describe("最紧的排布放在上限内", () => {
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

	it("多算不超过上界，且不少于 16n；真实字节不少于记账的三分之一", () => {
		const { extra, real, used, n } = extraFor(INPUT_TEMPLATE_MAX_CHARS);
		expect(extra).toBeLessThanOrEqual(bound(INPUT_TEMPLATE_MAX_CHARS));
		expect(extra).toBeGreaterThanOrEqual(16 * n);
		expect(real).toBeGreaterThanOrEqual(used / 3);
	});

	it("上限改成两倍：同样的上界断言不再成立", () => {
		const { extra } = extraFor(2 * INPUT_TEMPLATE_MAX_CHARS);
		expect(extra).toBeGreaterThan(bound(INPUT_TEMPLATE_MAX_CHARS));
	});
});

describe("超大的字面量", () => {
	it("第一次比较就停，不逐字符读", () => {
		const huge = "x".repeat(50_000_000);
		const budget = new ResolveBudget(BIG);
		expect(() => resolveInputs({ a: huge }, scopeOf(), budget)).toThrow(InputsTooLargeError);
		expect(budget.visited).toBeLessThanOrEqual(3);
		expect(budget.measured).toBeLessThanOrEqual(3);
		expect(budget.templateChars).toBeLessThanOrEqual(INPUT_TEMPLATE_MAX_CHARS);
	});
});

describe("共享的预算", () => {
	it("每次解析重新数文字；记满之后的解析在数文字之前就停", () => {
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
