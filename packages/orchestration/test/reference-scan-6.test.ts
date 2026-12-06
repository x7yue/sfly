import { describe, expect, it } from "vitest";
import {
	findReferences,
	InvalidReferenceError,
	ResolveBudget,
	resolveInputs,
} from "../src/index.js";
import { everyShortInput, randomInputs } from "./support/reference-inputs.js";

// 节点输入的解析逐段取出的引用，和 findReferences 的结果一致。

const VALUES: Record<string, unknown> = { a: "A", b: 7 };
const scope = { params: VALUES, earlierOutputs: new Map() };
const EXTRA = ["params.a", "params.b", "params.c"];

/** 失败时带上出错的那个引用的路径：位置取错会让路径不同。 */
type Outcome = { value: unknown } | { badPath: string };

/** 以 findReferences 的位置为准，算出输入应有的解析结果。 */
function expected(text: string): Outcome {
	const matches = findReferences(text);
	let out = "";
	let at = 0;
	for (const m of matches) {
		const name = /^params\.([a-c])$/.exec(m.path)?.[1];
		if (name === undefined || !(name in VALUES)) return { badPath: m.path };
		if (m.from === 0 && m.to === text.length) return { value: VALUES[name] };
		out += text.slice(at, m.from) + String(VALUES[name]);
		at = m.to;
	}
	return { value: out + text.slice(at) };
}

function actual(text: string): Outcome {
	try {
		const result = resolveInputs({ v: text }, scope, new ResolveBudget(1 << 24));
		return { value: result.v };
	} catch (error) {
		if (!(error instanceof InvalidReferenceError)) throw error;
		const end = error.message.indexOf(" }}: ");
		return { badPath: error.message.slice(4, end) };
	}
}

function firstDifference(inputs: Iterable<string>): string | undefined {
	for (const s of inputs) {
		if (JSON.stringify(actual(s)) !== JSON.stringify(expected(s))) return JSON.stringify(s);
	}
	return undefined;
}

describe("逐段取出的引用与 findReferences 一致", () => {
	it("命名用例", () => {
		const cases: Array<[string, Outcome]> = [
			["", { value: "" }],
			["plain", { value: "plain" }],
			["${{ params.a }}", { value: "A" }],
			["${{params.b}}", { value: 7 }],
			["x ${{ params.a }} y", { value: "x A y" }],
			["${{ params.a }}${{ params.b }}", { value: "A7" }],
			["${{ params.a\n}}", { value: "A" }],
			["${{ a }}", { badPath: "a" }],
			["${{\nparams.a}}", { value: "A" }],
			["${{ params.a\nb }}", { value: "${{ params.a\nb }}" }],
			["${{}}", { badPath: "" }],
			["${{ }}", { badPath: "" }],
			["${{params.a}}${{params.b", { value: "A${{params.b" }],
			["${{ ${{ params.a }}", { badPath: "${{ params.a" }],
			["${{params.a}} tail", { value: "A tail" }],
			["${{ params.a }}\n", { value: "A\n" }],
		];
		for (const [text, outcome] of cases) {
			expect(actual(text), JSON.stringify(text)).toEqual(outcome);
			expect(expected(text), JSON.stringify(text)).toEqual(outcome);
		}
	});

	it("随机拼接的输入", () => {
		expect(firstDifference(randomInputs(200_000, EXTRA))).toBeUndefined();
	});

	it("短输入的全部拼接", () => {
		const alphabet = ["${{", "}}", " ", "\n", "params.a", "params.c", "$"];
		expect(firstDifference(everyShortInput(6, alphabet))).toBeUndefined();
	});
});
