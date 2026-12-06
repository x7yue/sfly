// 入口参数名是原型上的名字（#917 第三部分）：constructor、toString 这类名字合参数名的规则，升级前保存的版本里还可能有
// __proto__（#910 之后新版本不许）。按参数名读普通对象只认自有的键，按参数名建对象一次建出（不往普通对象上按名字赋值）。
import { ResolveBudget } from "@sfly/orchestration";
import { describe, expect, it } from "vitest";
import { planRun } from "../src/engine/chain.js";
import { fillParams } from "../src/engine/params.js";
import { knownParams } from "../src/runs/known-params.js";
import { triggerInputs, withheldMainProblems, withheldNote } from "../src/runs/withheld-secrets.js";

const secret = (name: string, extra: Record<string, unknown> = {}) => ({
	name,
	type: "string" as const,
	required: false,
	secret: true,
	...extra,
});

/** 入口 → 异步任务节点 a（参数映射 `params`）→ 子流程入口 sub（参数 `subParams`）。 */
const withSubflow = (
	subParams: Record<string, unknown>[],
	params: Record<string, unknown> = {},
) => {
	const plan = planRun({
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id: "a", kind: "async", params, always: false },
			{ id: "sub", kind: "subflow_entry", name: "sub", params: subParams },
		],
		edges: [
			{ from: "entry", to: "a", kind: "chain" },
			{ from: "a", to: "sub", kind: "dispatch" },
		],
		packages: {},
		annotations: [],
	} as never);
	if ("errors" in plan) throw new Error(plan.errors.join("；"));
	return plan;
};

describe("secret 参数没给值的说明（不解析 secret 时）", () => {
	it("主链入口的必填 secret 参数叫 toString、constructor，请求里没给：照样说明（以前读到原型上的函数，当成给了）", () => {
		const declarations = ["toString", "constructor"].map((name) =>
			secret(name, { required: true }),
		);
		const problems = withheldMainProblems(declarations as never, {});
		expect(problems).toHaveLength(2);
		expect(problems[0]).toContain("参数 toString 是 secret 参数");
		expect(problems[1]).toContain("参数 constructor 是 secret 参数");
		// 给了就不说。
		expect(
			withheldMainProblems(declarations as never, { toString: "x", constructor: "y" }),
		).toEqual([]);
	});

	it("子流程的 secret 参数叫 constructor、toString，异步任务节点没映射：不说成「异步任务节点传的值」；默认值引用密钥时照实说", () => {
		const plan = withSubflow([secret("constructor"), secret("toString", { secret_ref: "tok" })]);
		const { withheld } = triggerInputs(plan, [], true, new Map());
		expect(withheld.warnings.join("\n")).not.toContain("异步任务节点");
		expect(withheld.warnings.join("\n")).toContain(
			"子流程 sub 的 secret 参数 toString 由它自己的默认值（引用项目密钥 tok）提供",
		);
	});

	it("派发时输入整值取自没解析的 secret 参数 toString（值是 null）：原因里写上它（以前读到原型上的函数，不写）", () => {
		const note = withheldNote({ host: "${{ params.toString }}" }, { host: null }, {}, [
			secret("toString"),
		] as never);
		expect(note).toContain("toString 是 null");
	});
});

describe("升级前保存的版本里叫 __proto__ 的参数", () => {
	it("fillParams：值是这个参数自己的键，结果的原型不变（以前往普通对象上赋值，改的是原型）", () => {
		const filled = fillParams(
			[{ name: "__proto__", type: "json", required: false, secret: false }],
			JSON.parse('{"__proto__": {"a": 1}}'),
		);
		if (!("params" in filled)) throw new Error(filled.errors.join("；"));
		expect(Object.getOwnPropertyDescriptor(filled.params, "__proto__")?.value).toEqual({ a: 1 });
		expect(Object.getPrototypeOf(filled.params)).toBe(Object.prototype);
	});

	it("子流程参数的已知值（预检用）：默认值是这个参数自己的键，原型不变", () => {
		const plan = withSubflow([
			{ name: "__proto__", type: "json", required: false, secret: false, default: { a: 1 } },
		]);
		const sub = knownParams(plan, {}, new ResolveBudget(1 << 20)).find(
			(k) => k.chain.entry.id === "sub",
		);
		expect(sub && Object.getOwnPropertyDescriptor(sub.params, "__proto__")?.value).toEqual({
			a: 1,
		});
		expect(sub && Object.getPrototypeOf(sub.params)).toBe(Object.prototype);
	});
});
