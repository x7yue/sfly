// 入口参数名是原型上的名字（#917 第三部分）：constructor、toString 这类名字合参数名的规则，升级前保存的版本里还可能有
// __proto__（#910 之后新版本不许）。按参数名读普通对象只认自有的键，按参数名建对象一次建出（不往普通对象上按名字赋值）。
import { ResolveBudget } from "@sfly/orchestration";
import { describe, expect, it } from "vitest";
import { planRun } from "../src/engine/chain.js";
import { fillParams } from "../src/engine/params.js";
import { knownParams } from "../src/runs/known-params.js";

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
