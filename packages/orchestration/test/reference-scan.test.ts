import { describe, expect, it } from "vitest";
import { findReferences, wholeReferenceText } from "../src/index.js";
import { scanWithWork, wholeWithWork } from "../src/reference-scan.js";
import { everyShortInput, randomInputs } from "./support/reference-inputs.js";

/** 旧的两个正则：用来对照新写法的结果。 */
const OLD_ALL = /\$\{\{\s*(.*?)\s*\}\}/g;
const OLD_WHOLE = /^\$\{\{\s*(.*?)\s*\}\}$/;
const oldAll = (s: string) =>
	[...s.matchAll(OLD_ALL)].map((m) => ({
		from: m.index as number,
		to: (m.index as number) + m[0].length,
		path: m[1] as string,
	}));
const oldWhole = (s: string) => OLD_WHOLE.exec(s)?.[1];

function same(s: string): boolean {
	return (
		JSON.stringify(findReferences(s)) === JSON.stringify(oldAll(s)) &&
		wholeReferenceText(s) === oldWhole(s)
	);
}

function firstDifference(inputs: Iterable<string>): string | undefined {
	for (const s of inputs) if (!same(s)) return JSON.stringify(s);
	return undefined;
}

function* everyCodeUnit(): Generator<string> {
	for (let c = 0; c < 65536; c++) {
		const ch = String.fromCharCode(c);
		yield `\${{${ch}a${ch}}}`;
		yield `${ch}\${{a}}${ch}`;
		yield `\${{a${ch}b}}`;
		yield `\${{${ch}}}`;
		yield `\${{a}}${ch}`;
	}
}

describe("引用解析与旧写法的结果一致", () => {
	it("命名用例", () => {
		const cases: Array<
			[string, Array<{ from: number; to: number; path: string }>, string | undefined]
		> = [
			["", [], undefined],
			["plain", [], undefined],
			["${{ params.a }}", [{ from: 0, to: 15, path: "params.a" }], "params.a"],
			["${{params.a}}", [{ from: 0, to: 13, path: "params.a" }], "params.a"],
			["x ${{ a }} y", [{ from: 2, to: 10, path: "a" }], undefined],
			[
				"${{ a }}${{ b }}",
				[
					{ from: 0, to: 8, path: "a" },
					{ from: 8, to: 16, path: "b" },
				],
				"a }}${{ b",
			],
			["${{ a\n}}", [{ from: 0, to: 8, path: "a" }], "a"],
			["${{ a\nb }}", [], undefined],
			["${{}}", [{ from: 0, to: 5, path: "" }], ""],
			["${{ }}", [{ from: 0, to: 6, path: "" }], ""],
			["${{a}}${{b", [{ from: 0, to: 6, path: "a" }], undefined],
			["${{ ${{ a }}", [{ from: 0, to: 12, path: "${{ a" }], "${{ a"],
			["${{a}} tail", [{ from: 0, to: 6, path: "a" }], undefined],
			["${{ a }}\n", [{ from: 0, to: 8, path: "a" }], undefined],
		];
		for (const [text, matches, whole] of cases) {
			expect(findReferences(text), JSON.stringify(text)).toEqual(matches);
			expect(wholeReferenceText(text), JSON.stringify(text)).toBe(whole);
			expect(same(text), JSON.stringify(text)).toBe(true);
		}
	});

	it("随机拼接的 40 万条输入", () => {
		expect(firstDifference(randomInputs(400_000))).toBeUndefined();
	});

	it("每个 UTF-16 码元放在五个位置", () => {
		expect(firstDifference(everyCodeUnit())).toBeUndefined();
	});

	it("八个记号、长度不超过 6 的全部拼接", () => {
		expect(firstDifference(everyShortInput(6))).toBeUndefined();
	});

	it("两个入口的统计版本给出同样的结果", () => {
		for (const s of ["x ${{ a }} y", "${{ a\n}}", "${{a}}${{b", "${{ a }}"]) {
			expect(scanWithWork(s).matches).toEqual(findReferences(s));
			expect(wholeWithWork(s).value).toBe(wholeReferenceText(s));
		}
	});
});
