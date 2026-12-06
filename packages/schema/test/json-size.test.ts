import { describe, expect, it, vi } from "vitest";
import { DiagnosticBudget, jsonBytes, scanJson } from "../src/json-size.js";

const real = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

const SAMPLES: Record<string, unknown> = {
	null: null,
	布尔: [true, false],
	数字: [0, -1, 1.5, 1e21, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY],
	空串: "",
	ascii: "plain text",
	转义: 'quote " backslash \\ tab \t newline \n bell \u0007 vt \u000b',
	汉字: "节点输入的内容",
	emoji: "a😀b",
	孤立代理项: ["\ud800", "\udc00", "x\ud800y", "\ud83d"],
	嵌套: { a: [1, { b: [null, "x", { c: "y" }] }], d: {} },
	空容器: [[], {}, [[]], { a: {} }],
	跳过的成员: { a: undefined, b: () => 1, c: Symbol("x"), d: 1 },
	数组里的占位: [undefined, () => 1, Symbol("x"), 2],
	键里的转义: { 'k"1': 1, "键\n": [2], "\ud800": 3 },
};

describe("jsonBytes", () => {
	it.each(Object.entries(SAMPLES))("%s：完整扫描和 JSON.stringify 的字节数一致", (_name, value) => {
		expect(jsonBytes(value, 1 << 20)).toEqual({ bytes: real(value), complete: true });
	});

	it("稀疏数组的空位写成 null", () => {
		const sparse: unknown[] = [1];
		sparse[3] = 2;
		expect(jsonBytes(sparse, 1000)).toEqual({ bytes: real(sparse), complete: true });
	});

	it("额度恰好够用时精确，少一个字节时是下界", () => {
		const value = { a: "xyz", b: [1, 2, 3] };
		const exact = real(value);
		expect(jsonBytes(value, exact)).toEqual({ bytes: exact, complete: true });
		const short = jsonBytes(value, exact - 1);
		expect(short.complete).toBe(false);
		expect(short.bytes).toBeLessThanOrEqual(exact);
	});

	it("额度不够时返回的是下界，不超过真实值", () => {
		const value = { list: Array.from({ length: 200 }, (_, i) => ({ i, text: "x".repeat(i) })) };
		for (const budget of [1, 7, 50, 333, 4000]) {
			const out = jsonBytes(value, budget);
			expect(out.complete).toBe(false);
			expect(out.bytes).toBeLessThanOrEqual(real(value));
		}
	});

	it("字符串的码元数超过剩余额度时不数字节", () => {
		const spy = vi.spyOn(Buffer, "byteLength");
		try {
			const out = jsonBytes("a".repeat(100), 50);
			expect(out).toEqual({ bytes: 102, complete: false });
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it("汉字、emoji 扣的是字节数，不是码元数", () => {
		const budget = new DiagnosticBudget(1000);
		const han = "汉".repeat(100);
		expect(scanJson(han, budget)).toEqual({ bytes: 302, complete: true });
		expect(budget.spent).toBe(302);
		const emoji = new DiagnosticBudget(1000);
		expect(scanJson("😀".repeat(100), emoji)).toEqual({ bytes: 402, complete: true });
		expect(emoji.spent).toBe(402);
	});

	it("孤立代理项按 6 字节", () => {
		expect(jsonBytes("\ud800".repeat(10), 1000)).toEqual({ bytes: 62, complete: true });
	});

	it("共用一份额度：访问的值个数不超过额度", () => {
		const shared = Array.from({ length: 1000 }, () => 0);
		const budget = new DiagnosticBudget(5000);
		let complete = true;
		for (let i = 0; i < 100 && complete; i++) complete = scanJson(shared, budget).complete;
		expect(complete).toBe(false);
		expect(budget.nodes).toBeLessThanOrEqual(5000);
		expect(budget.spent).toBeLessThanOrEqual(5000);
	});

	it("对象里被省略的成员不扣额度，数组里的写成 null 扣 4 字节", () => {
		const members: Record<string, undefined> = {};
		for (let i = 0; i < 1000; i++) members[`k${i}`] = undefined;
		const budget = new DiagnosticBudget(2);
		expect(scanJson(members, budget)).toEqual({ bytes: 2, complete: true });
		expect(budget.spent).toBe(2);
		expect(jsonBytes([undefined, undefined], 100)).toEqual({ bytes: 11, complete: true });
	});

	it("很深的嵌套不会栈溢出", () => {
		let value: unknown = 1;
		for (let i = 0; i < 100_000; i++) value = [value];
		expect(jsonBytes(value, 1 << 22)).toEqual({ bytes: 200_001, complete: true });
	});

	it("自己引用自己的结构在额度内停下", () => {
		const loop: unknown[] = [];
		loop.push(loop);
		const out = jsonBytes(loop, 10_000);
		expect(out.complete).toBe(false);
	});

	it("额度用尽后，同一份额度上的后续扫描立即停止", () => {
		const budget = new DiagnosticBudget(10);
		expect(scanJson("x".repeat(50), budget).complete).toBe(false);
		expect(budget.exhausted).toBe(true);
		expect(scanJson(1, budget).complete).toBe(false);
	});
});
