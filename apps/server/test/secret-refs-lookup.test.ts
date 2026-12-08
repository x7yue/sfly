// 触发前检查：触发请求引用项目密钥时按参数名查预设固定的和声明的参数；请求里的条数变大时依然正常完成，每个名字最多读一次，结果与原来一致。
import type { ParamDeclaration } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { type SecretRefCheck, secretRefProblems } from "../src/runs/secret-refs.js";

type Refs = [string, string][];

function refsOf(count: number, prefix = "r"): Refs {
	return Array.from({ length: count }, (_, i): [string, string] => [`${prefix}${i}`, `s${i}`]);
}

/** 数下标读取次数的数组。 */
function countedNames(names: string[]) {
	const reads = { n: 0 };
	const proxy = new Proxy(names, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads.n++;
			return Reflect.get(target, key, receiver);
		},
	});
	return { reads, names: proxy as string[] };
}

function declared(names: string[]): ParamDeclaration[] {
	return names.map((name) => ({ name, type: "string" }) as unknown as ParamDeclaration);
}

/** 原来的写法。 */
function secretRefProblemsBefore(
	refs: Refs,
	declarations: readonly ParamDeclaration[],
	presetParams: readonly string[],
	given: Record<string, unknown>,
): SecretRefCheck {
	const locked = refs.find(([param]) => presetParams.includes(param));
	if (locked) return { locked };
	const problems = refs.flatMap(([param]) => {
		if (!declarations.some((d) => d.name === param))
			return [`参数 ${param} 没有声明，不能引用密钥`];
		if (Object.hasOwn(given, param)) {
			return [`参数 ${param} 不能同时在 params 里给值、又在 secret_refs 里引用密钥`];
		}
		return [];
	});
	return problems.length > 0 ? { problems } : undefined;
}

function presetReads(count: number): number {
	const refs = refsOf(count);
	const { reads, names } = countedNames(Array.from({ length: count }, (_, i) => `p${i}`));
	const decl = declared(refs.map(([param]) => param));
	expect(secretRefProblems(refs, decl, names, {})).toBeUndefined();
	return reads.n;
}

describe("触发前检查：引用项目密钥时的参数查找", () => {
	it("请求变大，检查依然正常完成", () => {
		const small = presetReads(100);
		const large = presetReads(400);
		expect(large / small).toBeLessThan(5);
	});

	it("每个参数声明的名字最多读一次", () => {
		const reads = { names: 0 };
		const decl = Array.from({ length: 200 }, (_, i) => ({
			get name() {
				reads.names++;
				return `d${i}`;
			},
			type: "string",
		})) as unknown as ParamDeclaration[];
		const found = secretRefProblems(refsOf(50), decl, [], {});
		// 引用的参数都没有声明：每个引用一条问题（检查确实做了）。
		expect(found && "problems" in found && found.problems).toHaveLength(50);
		expect(reads.names).toBeLessThanOrEqual(200);
	});

	it("结果与原来一致", () => {
		const decl = declared(["a", "b", "c", "dup", "dup"]);
		const cases: {
			refs: Refs;
			presets: string[];
			given: Record<string, unknown>;
			declared?: string[];
		}[] = [
			// 没有问题。
			{ refs: [["a", "s1"]], presets: [], given: {} },
			// 同时命中「预设固定」和「没有声明」：先报预设固定，哪怕没声明的排在前面。
			{
				refs: [
					["zzz", "s1"],
					["b", "s2"],
				],
				presets: ["b"],
				given: {},
			},
			// 两个预设固定的：取引用顺序里第一个，不是预设里的顺序。
			{
				refs: [
					["c", "s1"],
					["a", "s2"],
				],
				presets: ["a", "c"],
				given: {},
			},
			// 预设固定的同时在 params 里给了值：仍然是预设固定。
			{ refs: [["a", "s1"]], presets: ["a"], given: { a: 1 } },
			// 没有声明、同时给值各一条，按引用顺序。
			{
				refs: [
					["b", "s1"],
					["nope", "s2"],
					["c", "s3"],
				],
				presets: [],
				given: { b: 1, c: null },
			},
			// 同名声明有两个。
			{ refs: [["dup", "s1"]], presets: [], given: {} },
			// 值是 undefined 也算给了值（`Object.hasOwn`）。
			{ refs: [["a", "s1"]], presets: [], given: { a: undefined } },
			// 名字像对象自带的键。
			{
				refs: [
					["constructor", "s1"],
					["__proto__", "s2"],
				],
				presets: [],
				given: {},
			},
			// 没有声明、同时给了值：只报没有声明。
			{ refs: [["nope", "s1"]], presets: [], given: { nope: 1 } },
			// 已声明、名字像对象自带的键、没给值：没有问题。
			{ refs: [["constructor", "s1"]], presets: [], given: {}, declared: ["constructor"] },
			// 预设固定为空，没有声明。
			{
				refs: [
					["x", "s1"],
					["y", "s2"],
				],
				presets: [],
				given: {},
			},
		];
		for (const { refs, presets, given, declared: extra } of cases) {
			const all = extra ? declared(extra) : decl;
			expect(secretRefProblems(refs, all, presets, given)).toEqual(
				secretRefProblemsBefore(refs, all, presets, given),
			);
		}
		// 已声明、名字像对象自带的键、没给值：没有问题。
		expect(
			secretRefProblems([["constructor", "s1"]], declared(["constructor"]), [], {}),
		).toBeUndefined();
		// 没有声明、同时给了值：只报没有声明。
		expect(secretRefProblems([["nope", "s1"]], decl, [], { nope: 1 })).toEqual({
			problems: ["参数 nope 没有声明，不能引用密钥"],
		});
		// 几个固定的结果：第一个出错的参数是哪个不变。
		expect(
			secretRefProblems(
				[
					["zzz", "s1"],
					["b", "s2"],
				],
				decl,
				["b"],
				{},
			),
		).toEqual({
			locked: ["b", "s2"],
		});
		expect(
			secretRefProblems(
				[
					["c", "s1"],
					["a", "s2"],
				],
				decl,
				["a", "c"],
				{},
			),
		).toEqual({
			locked: ["c", "s1"],
		});
		expect(
			secretRefProblems(
				[
					["b", "s1"],
					["nope", "s2"],
					["c", "s3"],
				],
				decl,
				[],
				{ b: 1, c: null },
			),
		).toEqual({
			problems: [
				"参数 b 不能同时在 params 里给值、又在 secret_refs 里引用密钥",
				"参数 nope 没有声明，不能引用密钥",
				"参数 c 不能同时在 params 里给值、又在 secret_refs 里引用密钥",
			],
		});
	});
});
