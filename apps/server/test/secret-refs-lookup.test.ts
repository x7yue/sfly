// 触发前检查：触发请求引用项目密钥时按参数名查声明的参数；请求里的条数变大时依然正常完成，每个名字最多读一次，结果与原来一致。
import type { ParamDeclaration } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { type SecretRefCheck, secretRefProblems } from "../src/runs/secret-refs.js";

type Refs = [string, string][];

function refsOf(count: number, prefix = "r"): Refs {
	return Array.from({ length: count }, (_, i): [string, string] => [`${prefix}${i}`, `s${i}`]);
}

function declared(names: string[]): ParamDeclaration[] {
	return names.map((name) => ({ name, type: "string" }) as unknown as ParamDeclaration);
}

/** 原来的写法（不含已移除的预设锁定）。 */
function secretRefProblemsBefore(
	refs: Refs,
	declarations: readonly ParamDeclaration[],
	given: Record<string, unknown>,
): SecretRefCheck {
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

describe("触发前检查：引用项目密钥时的参数查找", () => {
	it("每个参数声明的名字最多读一次", () => {
		const reads = { names: 0 };
		const decl = Array.from({ length: 200 }, (_, i) => ({
			get name() {
				reads.names++;
				return `d${i}`;
			},
			type: "string",
		})) as unknown as ParamDeclaration[];
		const found = secretRefProblems(refsOf(50), decl, {});
		// 引用的参数都没有声明：每个引用一条问题（检查确实做了）。
		expect(found && "problems" in found && found.problems).toHaveLength(50);
		expect(reads.names).toBeLessThanOrEqual(200);
	});

	it("结果与原来一致", () => {
		const decl = declared(["a", "b", "c", "dup", "dup"]);
		const cases: {
			refs: Refs;
			given: Record<string, unknown>;
			declared?: string[];
		}[] = [
			// 没有问题。
			{ refs: [["a", "s1"]], given: {} },
			// 没有声明、同时给值各一条，按引用顺序。
			{
				refs: [
					["b", "s1"],
					["nope", "s2"],
					["c", "s3"],
				],
				given: { b: 1, c: null },
			},
			// 同名声明有两个。
			{ refs: [["dup", "s1"]], given: {} },
			// 值是 undefined 也算给了值（`Object.hasOwn`）。
			{ refs: [["a", "s1"]], given: { a: undefined } },
			// 名字像对象自带的键。
			{
				refs: [
					["constructor", "s1"],
					["__proto__", "s2"],
				],
				given: {},
			},
			// 没有声明、同时给了值：只报没有声明。
			{ refs: [["nope", "s1"]], given: { nope: 1 } },
			// 已声明、名字像对象自带的键、没给值：没有问题。
			{ refs: [["constructor", "s1"]], given: {}, declared: ["constructor"] },
			// 没有声明。
			{
				refs: [
					["x", "s1"],
					["y", "s2"],
				],
				given: {},
			},
		];
		for (const { refs, given, declared: extra } of cases) {
			const all = extra ? declared(extra) : decl;
			expect(secretRefProblems(refs, all, given)).toEqual(
				secretRefProblemsBefore(refs, all, given),
			);
		}
		// 已声明、名字像对象自带的键、没给值：没有问题。
		expect(
			secretRefProblems([["constructor", "s1"]], declared(["constructor"]), {}),
		).toBeUndefined();
		// 没有声明、同时给了值：只报没有声明。
		expect(secretRefProblems([["nope", "s1"]], decl, { nope: 1 })).toEqual({
			problems: ["参数 nope 没有声明，不能引用密钥"],
		});
		expect(
			secretRefProblems(
				[
					["b", "s1"],
					["nope", "s2"],
					["c", "s3"],
				],
				decl,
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
