import { describe, expect, it, vi } from "vitest";
import {
	findReferences,
	isWholeRunState,
	RUN_STATE_PATH,
	referencesIn,
	runStateUses,
	wholeReference,
	wholeReferenceText,
} from "../src/index.js";

vi.mock("../src/reference-scan.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/reference-scan.js")>();
	return {
		...actual,
		findReferences: vi.fn(actual.findReferences),
		wholeReferenceText: vi.fn(actual.wholeReferenceText),
	};
});

/** 调用 run 之后，两个入口各被调用了几次。 */
function calls(run: () => unknown): { all: number; whole: number } {
	vi.mocked(findReferences).mockClear();
	vi.mocked(wholeReferenceText).mockClear();
	run();
	return {
		all: vi.mocked(findReferences).mock.calls.length,
		whole: vi.mocked(wholeReferenceText).mock.calls.length,
	};
}

/** 旧的写法：两个正则加上各使用处原来的组合方式，用来对照。 */
const OLD_ALL = /\$\{\{\s*(.*?)\s*\}\}/g;
const OLD_WHOLE = /^\$\{\{\s*(.*?)\s*\}\}$/;
function oldReferencesIn(value: string): (string | null)[] {
	const paths = [...value.matchAll(OLD_ALL)].map((m) => m[1] as string);
	const rest = value.replace(OLD_ALL, "");
	return rest.includes("${{") ? [...paths, null] : paths;
}
function oldWholeReference(value: string): string | undefined {
	const path = OLD_WHOLE.exec(value)?.[1];
	return path === undefined || path.includes("}}") ? undefined : path;
}
function oldIsWholeRunState(value: string): boolean {
	const whole = OLD_WHOLE.exec(value);
	return whole !== null && !whole[1]?.includes("}}") && RUN_STATE_PATH.test(whole[1] as string);
}
function oldRunStateUses(value: string): { whole: boolean }[] {
	if (oldIsWholeRunState(value)) return [{ whole: true }];
	return [...value.matchAll(OLD_ALL)]
		.filter((m) => RUN_STATE_PATH.test(m[1] as string))
		.map(() => ({ whole: false }));
}

const INPUTS = [
	"",
	"plain",
	"${{ params.a }}",
	"${{params.a}}",
	"x ${{ params.a }} y ${{ nodes.n.outputs.k }}",
	"${{ run.state }}",
	"${{run.state}}",
	"a ${{ run.state }} b",
	"${{ run.state }}${{ run.state }}",
	"${{ run.state }} ${{ params.a }}",
	"${{ a }}${{ b }}",
	"${{ a\n}}",
	"${{ a\nb }}",
	"${{ ${{ a }}",
	"${{a}}${{b",
	"${{",
	"}}",
	"${{ }}",
	"${{}}",
	"prefix ${{ unclosed",
	"${{ a }} ${{",
	"${{ a }}\n",
	"$${{ a }}{{ b",
	"${${{ a }}{ b",
	"a ${{ x }} ${${{ y }}{ z",
];

describe("使用处与旧写法的结果一致", () => {
	it.each(INPUTS)("%j", (s) => {
		expect(referencesIn(s)).toEqual(oldReferencesIn(s));
		expect(wholeReference(s)).toBe(oldWholeReference(s));
		expect(isWholeRunState(s)).toBe(oldIsWholeRunState(s));
		expect(runStateUses(s)).toEqual(oldRunStateUses(s));
	});

	it("嵌套的数组和对象逐个字符串处理", () => {
		expect(referencesIn({ a: "${{ params.a }}", b: ["x ${{ params.b }}", 1, null] })).toEqual([
			"params.a",
			"params.b",
		]);
	});

	it("拼接后才出现的起始记号算作无法识别的引用", () => {
		expect(referencesIn("${{ a }} ${{ b")).toEqual(["a", null]);
		expect(referencesIn("${{ a\nb }}")).toEqual([null]);
		expect(referencesIn("$${{ a }}{{ b")).toEqual(["a", null]);
		expect(referencesIn("${${{ a }}{ b")).toEqual(["a", null]);
	});

	describe("每个使用处对同一段文字各入口至多调用一次", () => {
		it.each(INPUTS)("%j", (s) => {
			expect(calls(() => referencesIn(s))).toEqual({ all: 1, whole: 0 });
			expect(calls(() => wholeReference(s))).toEqual({ all: 0, whole: 1 });
			expect(calls(() => isWholeRunState(s))).toEqual({ all: 0, whole: 1 });
			const whole = isWholeRunState(s);
			expect(calls(() => runStateUses(s))).toEqual({ all: whole ? 0 : 1, whole: 1 });
		});
	});
});
