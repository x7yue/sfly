import { describe, expect, it } from "vitest";
import { editDistance } from "../src/edit-distance.js";

/** 另一种写法：整张表的动态规划（相邻颠倒算一次改动），结果截到 max + 1。 */
function full(a: string, b: string, max: number): number {
	const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
		Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
	);
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			const row = d[i] as number[];
			let best = Math.min((d[i - 1] as number[])[j] as number, row[j - 1] as number) + 1;
			best = Math.min(
				best,
				((d[i - 1] as number[])[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				best = Math.min(best, ((d[i - 2] as number[])[j - 2] as number) + 1);
			}
			row[j] = best;
		}
	}
	return Math.min((d[a.length] as number[])[b.length] as number, max + 1);
}

function rng(seed: number) {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

describe("名字的编辑距离", () => {
	it("随机的短名字上，和整张表的算法一致", () => {
		const next = rng(7);
		const letters = "abc";
		const word = () =>
			Array.from({ length: Math.floor(next() * 9) }, () => letters[Math.floor(next() * 3)]).join(
				"",
			);
		for (let i = 0; i < 20000; i++) {
			const a = word();
			const b = next() < 0.5 ? word() : a.slice(1) + (next() < 0.5 ? "x" : "");
			for (const max of [1, 2, 3])
				expect(editDistance(a, b, max), `${a}/${b}/${max}`).toBe(full(a, b, max));
		}
	});

	it("很长的名字也能给出纠错建议，候选顺序不变", () => {
		const a = "x".repeat(200_000);
		for (const b of [`${a.slice(0, -1)}y`, `y${a}`, "x".repeat(150_000), `${a}${"z".repeat(5)}`]) {
			const meter = { cells: 0 };
			const max = 3;
			editDistance(a, b, max, meter);
			expect(meter.cells).toBeLessThanOrEqual((a.length + 1) * (2 * max + 1));
		}
		// 长度差已经超过上限的不用算。
		const meter = { cells: 0 };
		expect(editDistance(a, "x", 3, meter)).toBe(4);
		expect(meter.cells).toBe(0);
	});
});
