// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { ResolveBudget } from "@sfly/orchestration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planRun } from "../src/engine/chain.js";
import { TRIGGER_RESOLVE_TOTAL_BYTES } from "../src/runs/resolve-limits.js";
import { secretSizePreflight } from "../src/runs/secret-size-preflight.js";
import { orchestration, param, spawn } from "./support/chains.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import type { FakeAgent } from "./support/fake-agent.js";

// 一次触发、一次预检里所有解析共用一份预算；预设很多时预检的工作量也有上限。

const created = vi.hoisted(() => ({ budgets: [] as { limit: number }[] }));

vi.mock("@sfly/orchestration", async (importOriginal) => {
	const original = await importOriginal<typeof import("@sfly/orchestration")>();
	class CountingBudget extends original.ResolveBudget {
		constructor(limit: number, options?: ConstructorParameters<typeof original.ResolveBudget>[1]) {
			super(limit, options);
			created.budgets.push(this);
		}
	}
	return { ...original, ResolveBudget: CountingBudget };
});

const document = () => ({
	...orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [param("a", { required: false })] },
				spawn("x", { k: "${{ params.a }}" }),
			],
			[
				{ id: "sub", kind: "subflow_entry", name: "S", params: [param("k")] },
				{
					id: "s1",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { v: "${{ params.k }}" },
				},
			],
		],
		[["x", "sub"]],
	),
	default_agent: "worker",
});

/** 这一段里创建的、触发或预检用的预算（派发用的预算上限不同）。 */
const entranceBudgets = (from: number) =>
	created.budgets.slice(from).filter((b) => b.limit === TRIGGER_RESOLVE_TOTAL_BYTES);

describe("一次触发、一次预检各用一份预算", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
		agent = await connectPreparing(rig, "worker", 4);
	});
	afterEach(async () => {
		await agent.disconnect();
		await rig.close();
	});

	it("触发", async () => {
		const id = await rig.api.orchestrationWith(document(), "trigger");
		const before = created.budgets.length;
		await rig.api.triggerOk(id, { a: "value" });
		expect(entranceBudgets(before)).toHaveLength(1);
		const budget = entranceBudgets(before)[0] as ResolveBudget;
		expect(budget.visited).toBeGreaterThan(0);
	}, 60_000);

	it("预检", async () => {
		const id = await rig.api.orchestrationWith(document(), "preflight");
		const before = created.budgets.length;
		const res = await rig.api.get(`/orchestrations/${id}/preflight`);
		expect(res.status, await res.clone().text()).toBe(200);
		expect(entranceBudgets(before)).toHaveLength(1);
	}, 60_000);
});

// 预检里的预设：个数多、值大时，处理的预设个数和读过的节点数都有上限。

/** 比预检最多处理的预设个数多得多。 */
const MANY_PRESETS = 500;
/** 不超过预检处理个数的预设个数。 */
const FEW_PRESETS = 64;
/** 一个预设里值的长度。 */
const VALUE = 200;
/** 预设里没被引用的那个值的长度。 */
const EXTRA = 4_000;
/** 只够处理几个预设的预算。 */
const SMALL_BUDGET = 128 * 1024;

const secretPlan = () => {
	const planned = planRun({
		default_agent: "worker",
		nodes: [
			{ id: "entry", kind: "entry", params: [{ name: "a", type: "string", required: false }] },
			{ id: "x", kind: "async", params: { k: "${{ params.a }}" }, always: false },
			{
				id: "sub",
				kind: "subflow_entry",
				name: "S",
				params: [{ name: "k", type: "string", required: false, secret: true }],
			},
			{
				id: "s1",
				kind: "package",
				package: "stub",
				node: "echo",
				inputs: { v: "${{ params.k }}" },
			},
		],
		edges: [
			{ from: "entry", to: "x", kind: "chain" },
			{ from: "x", to: "sub", kind: "dispatch" },
			{ from: "sub", to: "s1", kind: "chain" },
		],
		packages: { stub: "1.0.0" },
		annotations: [],
	} as never);
	if ("errors" in planned) throw new Error(planned.errors.join("；"));
	return planned;
};

const presets = (count: number, value: string, extra = 0) =>
	Array.from({ length: count }, (_, i) => ({
		id: `p${i}`,
		name: `preset-${i}`,
		stored: {},
		problems: [],
		missing: [],
		values: { a: `${value}${i}`, ...(extra > 0 ? { extra: "e".repeat(extra) } : {}) },
		secrets: new Set<string>(),
	})) as never;

describe("预检里的预设", () => {
	it("预设再多，读过的节点数不再增加", async () => {
		const plan = secretPlan();
		const few = new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES);
		await secretSizePreflight({ plan, presets: presets(FEW_PRESETS, "v".repeat(VALUE)) }, few);
		const many = new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES);
		await secretSizePreflight({ plan, presets: presets(MANY_PRESETS, "v".repeat(VALUE)) }, many);
		expect(few.visited).toBeGreaterThan(0);
		expect(many.visited).toBe(few.visited);
		expect(many.used).toBe(few.used);
	});

	it("预设里没被引用的值也记预算：记满之后剩下的预设不再检查，结果不报错也不多出问题", async () => {
		const plan = secretPlan();
		const withExtra = (count: number) => presets(count, "v", EXTRA);
		const small = new ResolveBudget(SMALL_BUDGET);
		const result = await secretSizePreflight({ plan, presets: withExtra(MANY_PRESETS) }, small);
		expect(result.problems).toEqual([]);
		expect(small.used).toBeLessThanOrEqual(small.limit);
		const all = new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES);
		await secretSizePreflight({ plan, presets: withExtra(MANY_PRESETS) }, all);
		expect(small.visited).toBeLessThan(all.visited);
	});
});
