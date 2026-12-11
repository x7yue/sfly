import { DiagnosticBudget } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { assignTooLargeMessage } from "../src/engine/assign-size.js";

describe("输入太大的失败说明", () => {
	it("只列出一部分输入，并提示还有其他输入", () => {
		const KEYS = 200_000;
		const target: Record<string, unknown> = {};
		for (let i = 0; i < KEYS; i++) target[`k${i}`] = 1;
		const visited = { n: 0 };
		const inputs = new Proxy(target, {
			getOwnPropertyDescriptor(t, key) {
				visited.n++;
				return Reflect.getOwnPropertyDescriptor(t, key);
			},
		});
		const budget = new DiagnosticBudget(2_000);
		const { message, more, listed } = assignTooLargeMessage({
			subject: "节点 s",
			inputs,
			budget,
			lowerBound: 10_000_000,
			limit: 1_000_000,
		});
		expect(more).toBe(true);
		expect(listed).toBeGreaterThan(0);
		expect(listed).toBeLessThan(2_100);
		expect(visited.n).toBeLessThanOrEqual(2 * (listed + 2));
		expect(message).toContain("没有统计");
		expect(message).not.toMatch(/\d{5,} 个输入/);
	});

	it("输入都能列出时全部列出", () => {
		const { message, more, listed } = assignTooLargeMessage({
			subject: "节点 s",
			inputs: { a: "x", b: "y" },
			budget: new DiagnosticBudget(10_000),
			lowerBound: 10_000_000,
			limit: 1_000_000,
		});
		expect(more).toBe(false);
		expect(listed).toBe(2);
		expect(message).not.toContain("没有统计");
	});
});
