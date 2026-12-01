// 场景在每台 Agent 上同时执行的任务数的上界（#475，`slotDemand`）：纯函数，只看执行计划。
// 链是顺序执行的，一条链同一时刻最多一个任务；一次运行里每个子流程最多一个实例；停止子流程节点停掉的子流程不再算。
import { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { planRun, type RunPlan } from "../src/engine/chain.js";
import { slotDemand } from "../src/runs/slot-demand.js";
import { echo, type Node, orchestration, spawn } from "./support/chains.js";

const entry: Node = { id: "entry", kind: "entry", params: [] };
const sub = (id: string): Node => ({ id, kind: "subflow_entry", name: id, params: [] });
const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });
const on = (agent: string, node: Node): Node => ({ ...node, agent });

/** 场景（默认 Agent agent-a）的执行计划。 */
function planOf(chains: Node[][], dispatch: Array<[string, string]>): RunPlan {
	const plan = planRun(StoredOrchestrationDocument.parse(orchestration(chains, dispatch)));
	if ("errors" in plan) throw new Error(plan.errors.join("；"));
	return plan;
}

/** Agent → 上界和最坏那一刻各有一个任务的链。 */
const demandOf = (plan: RunPlan) =>
	Object.fromEntries([...slotDemand(plan, "agent-a")].map(([agent, chains]) => [agent, chains]));

describe("场景在每台 Agent 上同时执行的任务数的上界", () => {
	it("只有主链：一条链同一时刻最多一个任务，上界是 1", () => {
		const plan = planOf([[entry, echo("a"), echo("b"), echo("c")]], []);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry"] });
	});

	it("主链加并行的子流程：触发之后主链和子流程各一个，上界是 2；没有包节点的位置不算", () => {
		const plan = planOf(
			[
				[entry, echo("a"), spawn("go"), echo("b")],
				[sub("s1"), echo("x")],
			],
			[["go", "s1"]],
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry", "s1"] });
	});

	it("主链加 5 个子流程，都派到同一台 Agent：上界是 6", () => {
		const subs = ["s1", "s2", "s3", "s4", "s5"];
		const plan = planOf(
			[
				[entry, ...subs.map((s) => spawn(`go-${s}`)), echo("soak")],
				...subs.map((s) => [sub(s), echo(`run-${s}`)]),
			],
			subs.map((s) => [`go-${s}`, s] as [string, string]),
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry", ...subs] });
	});

	it("嵌套两层：子流程再触发子流程，三条链各一个，上界是 3", () => {
		const plan = planOf(
			[
				[entry, spawn("go"), echo("a")],
				[sub("s1"), spawn("deeper"), echo("x")],
				[sub("s2"), echo("y")],
			],
			[
				["go", "s1"],
				["deeper", "s2"],
			],
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry", "s1", "s2"] });
	});

	it("子流程被停止之后再触发另一个：不叠加，上界是 2", () => {
		const plan = planOf(
			[
				[entry, spawn("go1"), echo("a"), stop("halt", "s1"), spawn("go2"), echo("b")],
				[sub("s1"), echo("x")],
				[sub("s2"), echo("y")],
			],
			[
				["go1", "s1"],
				["go2", "s2"],
			],
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry", "s1"] });
	});

	it("停止子流程时连同它触发的一起停：嵌套的子流程也不再算", () => {
		const plan = planOf(
			[
				[entry, spawn("go1"), echo("a"), stop("halt", "s1"), spawn("go3"), echo("b")],
				[sub("s1"), spawn("deeper"), echo("x")],
				[sub("s2"), echo("y")],
				[sub("s3"), echo("z")],
			],
			[
				["go1", "s1"],
				["deeper", "s2"],
				["go3", "s3"],
			],
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry", "s1", "s2"] });
	});

	it("同一条链上的节点派到不同的 Agent：每台 Agent 各算各的", () => {
		const plan = planOf(
			[
				[entry, echo("a"), spawn("go"), on("agent-b", echo("b"))],
				[sub("s1"), on("agent-b", echo("x")), echo("y")],
			],
			[["go", "s1"]],
		);
		expect(demandOf(plan)).toEqual({ "agent-a": ["entry"], "agent-b": ["entry", "s1"] });
	});
});
