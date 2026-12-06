import { describe, expect, it } from "vitest";
import { findReferences, wholeReferenceText } from "../src/index.js";

/** 20 万字符的各种形状；每种形状热身一次后取 5 次的中位数，要求在宽松的上限内完成。 */
const SHAPES: Record<string, (n: number) => string> = {
	重复开头: (n) => "${{".repeat(n / 3),
	空白堆叠: (n) => `\${{${" ".repeat(n)}`,
	长路径无结尾: (n) => `\${{ ${"a".repeat(n)}`,
	结尾前的空白: (n) => `\${{ a${" ".repeat(n)}}`,
	嵌套花括号: (n) => `${"${{a".repeat(n / 4)}}}`,
	换行夹杂: (n) => `${"${{ x\n".repeat(n / 6)}}}`,
	连续引用: (n) => "${{a}}".repeat(n / 6),
};

function median(values: number[]): number {
	return [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)] as number;
}

describe("20 万字符的输入在宽松上限内完成", () => {
	for (const [name, make] of Object.entries(SHAPES)) {
		it(`形状：${name}`, () => {
			const text = make(200_000);
			const once = () => {
				const t0 = performance.now();
				findReferences(text);
				wholeReferenceText(text);
				return performance.now() - t0;
			};
			once();
			const runs = Array.from({ length: 5 }, once);
			expect(median(runs)).toBeLessThanOrEqual(2000);
		});
	}
});
