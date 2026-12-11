// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { ResolveBudget } from "@sfly/orchestration";
import { describe, expect, it } from "vitest";
import { planRun } from "../src/engine/chain.js";
import { knownParams, resolved } from "../src/runs/known-params.js";
import { fixedSecretSizeProblem } from "../src/runs/secret-size.js";

// 各调用点的结果：不抛、不产出这一项、不误报。

const SMALL_BUDGET = 256;
const LARGE_VALUE = 4 * SMALL_BUDGET;

const plan = (params: Record<string, unknown>, subParams: Record<string, unknown>[]) => {
	const planned = planRun({
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [{ name: "a", type: "string", required: false }] },
			{ id: "x", kind: "async", params, always: false },
			{ id: "sub", kind: "subflow_entry", name: "sub", params: subParams },
			{
				id: "p",
				kind: "package",
				package: "demo",
				node: "pick",
				inputs: { target: "${{ params.k }}" },
			},
		],
		edges: [
			{ from: "entry", to: "x", kind: "chain" },
			{ from: "x", to: "sub", kind: "dispatch" },
			{ from: "sub", to: "p", kind: "chain" },
		],
		packages: { demo: "1.0.0" },
		annotations: [],
	} as never);
	if ("errors" in planned) throw new Error(planned.errors.join("；"));
	return planned;
};

const subParam = (extra: Record<string, unknown> = {}) => ({
	name: "k",
	type: "string",
	required: false,
	secret: false,
	...extra,
});
const mapped = () => plan({ k: "${{ params.a }}" }, [subParam()]);
const known = (chains: ReturnType<typeof knownParams>) =>
	chains.find((c) => c.chain.entry.id === "sub")?.params ?? {};

describe("各调用点的结果", () => {
	const large = "v".repeat(LARGE_VALUE);

	it("子流程参数的映射（knownParams）：这个参数当作不知道，不抛", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		const chains = knownParams(mapped(), { a: large }, budget);
		expect(known(chains)).not.toHaveProperty("k");
		expect(budget.used).toBe(SMALL_BUDGET);
	});

	it("对照 1", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		expect(known(knownParams(mapped(), { a: "ok" }, budget))).toEqual({ k: "ok" });
		expect(budget.used).toBeLessThan(SMALL_BUDGET);
	});

	it("子流程参数的映射 2：当作不知道", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		const chains = knownParams(plan({ k: large }, [subParam()]), {}, budget);
		expect(known(chains)).not.toHaveProperty("k");
	});

	it("单个值的解析：undefined，不抛", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		expect(resolved("${{ params.a }}", { a: large }, budget)).toBeUndefined();
		expect(resolved("${{ params.a }}", { a: "ok" }, new ResolveBudget(SMALL_BUDGET))).toBe("ok");
	});

	it("secret 参数的检查：不产生阻断项", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		const secretPlan = plan({}, [subParam({ secret: true, default: large })]);
		expect(fixedSecretSizeProblem(secretPlan, budget)).toBeUndefined();
	});

	it("再次调用结果不变", () => {
		const budget = new ResolveBudget(SMALL_BUDGET);
		knownParams(mapped(), { a: large }, budget);
		const visited = budget.visited;
		const measured = budget.measured;
		knownParams(mapped(), { a: large }, budget);
		expect(budget.visited).toBe(visited);
		expect(budget.measured).toBe(measured);
	});
});
