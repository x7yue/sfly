import { describe, expect, it } from "vitest";
import { ResolveBudget, resolveInputs, wholeReference } from "../src/resolve.js";

describe("整值引用", () => {
	it("值恰好是一个引用：返回路径；引用加文字、两段引用夹文字都不是", () => {
		expect(wholeReference("${{ params.a }}")).toBe("params.a");
		expect(wholeReference("${{params.a}}")).toBe("params.a");
		expect(wholeReference("x-${{ params.a }}")).toBeUndefined();
		expect(wholeReference("${{ params.a }}-x")).toBeUndefined();
		expect(wholeReference("${{ params.a }}-${{ params.b }}")).toBeUndefined();
		expect(wholeReference("plain")).toBeUndefined();
	});

	it("解析用的是同一个判断：两段引用夹文字按字符串拼接，整值引用保持原类型", () => {
		const scope = { params: { a: 1, b: { k: 2 } }, earlierOutputs: new Map() };
		expect(
			resolveInputs({ v: "${{ params.a }}-${{ params.a }}" }, scope, new ResolveBudget(1 << 20)),
		).toEqual({ v: "1-1" });
		expect(resolveInputs({ v: "${{ params.b }}" }, scope, new ResolveBudget(1 << 20))).toEqual({
			v: { k: 2 },
		});
	});
});
