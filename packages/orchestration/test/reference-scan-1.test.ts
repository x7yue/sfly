import { describe, expect, it } from "vitest";
import { newWork, scanWithWork, type Work, wholeWithWork } from "../src/reference-scan.js";

/** 九种形状的输入，n 是大致的字符数。 */
const SHAPES: Record<string, (n: number) => string> = {
	A: (n) => "${{ ".repeat(n / 4),
	B: (n) => `\${{${" ".repeat(n)}x`,
	C: (n) => `${"${{ x\n".repeat(n / 6)}}}`,
	D: (n) => `${"${{ a ".repeat(n / 6)}}}`,
	E: (n) => `\${{${" ".repeat(n)}}}`,
	F: (n) => "${{a}}".repeat(n / 6),
	G: (n) => `${"${{ x\n".repeat(n / 12)}${" ".repeat(n / 2)}}}`,
	H: (n) => `${"${{".repeat(n / 3)} a }}`,
	I: (n) => `${"${{ a ".repeat(n / 6)}\nb }}`,
};

const KEYS = Object.keys(newWork()) as Array<keyof Work>;

/** 计数项的绝对上界：调用次数不超过起始记号数，条目数不超过 n/5，其余不超过 n。 */
function bound(key: keyof Work, n: number): number {
	if (key.endsWith("Calls")) return n / 3 + 1;
	if (key === "items") return n / 5 + 1;
	return n;
}

describe.each(["scan", "whole"] as const)("统计入口 %s", (kind) => {
	const run = (s: string) => (kind === "scan" ? scanWithWork(s).work : wholeWithWork(s).work);
	for (const [name, make] of Object.entries(SHAPES)) {
		it(`形状 ${name}：输入长度乘以 4 后，各项计数的增长在比例上界内，且不超过绝对上界`, () => {
			const small = make(20_000);
			const large = make(80_000);
			const a = run(small);
			const b = run(large);
			for (const key of KEYS) {
				expect(b[key], `${key} 比例`).toBeLessThanOrEqual(5 * a[key] + 16);
				expect(b[key], `${key} 上界`).toBeLessThanOrEqual(bound(key, large.length));
			}
		});
	}
});

describe("小输入的计数精确", () => {
	it("scan：x ${{ a }} y", () => {
		expect(scanWithWork("x ${{ a }} y").work).toEqual({
			startCalls: 2,
			startScan: 4,
			leadWs: 1,
			closeCalls: 1,
			closeScan: 2,
			closeWs: 1,
			ltCalls: 1,
			ltScan: 6,
			hasCalls: 0,
			items: 1,
			pathChars: 1,
		});
	});
	it("scan：${{ a\\n}}", () => {
		expect(scanWithWork("${{ a\n}}").work).toEqual({
			startCalls: 2,
			startScan: 0,
			leadWs: 1,
			closeCalls: 1,
			closeScan: 2,
			closeWs: 1,
			ltCalls: 1,
			ltScan: 1,
			hasCalls: 0,
			items: 1,
			pathChars: 1,
		});
	});
	it("scan：${{a}}${{b", () => {
		expect(scanWithWork("${{a}}${{b").work).toEqual({
			startCalls: 2,
			startScan: 0,
			leadWs: 0,
			closeCalls: 2,
			closeScan: 2,
			closeWs: 0,
			ltCalls: 1,
			ltScan: 7,
			hasCalls: 0,
			items: 1,
			pathChars: 1,
		});
	});
	it("whole：x ${{ a }} y 不是整段引用，只做两次开头结尾判断", () => {
		expect(wholeWithWork("x ${{ a }} y").work).toEqual({ ...newWork(), hasCalls: 1 });
	});
	it("whole：${{ a\\n}}", () => {
		expect(wholeWithWork("${{ a\n}}").work).toEqual({
			...newWork(),
			leadWs: 1,
			closeWs: 1,
			ltCalls: 1,
			ltScan: 1,
			hasCalls: 2,
			items: 1,
			pathChars: 1,
		});
	});
});
