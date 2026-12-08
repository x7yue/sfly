// 场景在每台 Agent 上同时执行的任务数的上界（slotDemand）：文档变大时依然正常完成；
// 很大的场景计算量有上限，到了不给提醒，不拖住请求。
import { dispatchAgentOf } from "@sfly/orchestration";
import { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { planRun, type RunPlan } from "../src/engine/chain.js";
import { SLOT_VISITS_MAX, type SlotMeter, slotDemand } from "../src/runs/slot-demand.js";
import { echo, type Node, orchestration, spawn } from "./support/chains.js";

const entry: Node = { id: "entry", kind: "entry", params: [] };
const sub = (id: string): Node => ({ id, kind: "subflow_entry", name: id, params: [] });
const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });

function planOf(chains: Node[][], dispatch: Array<[string, string]>): RunPlan {
	const planned = planRun(StoredOrchestrationDocument.parse(orchestration(chains, dispatch)));
	if ("errors" in planned) throw new Error(planned.errors.join("；"));
	return planned;
}

function layered(layers: number): RunPlan {
	const chains: Node[][] = [[entry, spawn("go-a"), spawn("go-b"), echo("end")]];
	const dispatch: Array<[string, string]> = [
		["go-a", "s1"],
		["go-b", "s1"],
	];
	for (let i = 1; i <= layers; i++) {
		const last = i === layers;
		chains.push([sub(`s${i}`), ...(last ? [] : [spawn(`a${i}`), spawn(`b${i}`)]), echo(`p${i}`)]);
		if (!last) dispatch.push([`a${i}`, `s${i + 1}`], [`b${i}`, `s${i + 1}`]);
	}
	return planOf(chains, dispatch);
}

function clique(count: number): RunPlan {
	const ids = Array.from({ length: count }, (_, i) => `s${i}`);
	const chains: Node[][] = [[entry, spawn("go"), echo("end")]];
	const dispatch: Array<[string, string]> = [["go", "s0"]];
	for (const id of ids) {
		const others = ids.filter((other) => other !== id);
		chains.push([sub(id), ...others.map((other) => spawn(`${id}-${other}`)), echo(`p-${id}`)]);
		for (const other of others) dispatch.push([`${id}-${other}`, other]);
	}
	return planOf(chains, dispatch);
}

const measure = (plan: RunPlan) => {
	const meter: SlotMeter = { visits: 0 };
	const demand = slotDemand(plan, "agent-a", meter);
	return { demand, visits: meter.visits };
};

describe("slotDemand 的计算", () => {
	it("文档变大，计算依然正常完成", () => {
		const small = measure(layered(8)).visits;
		const large = measure(layered(16)).visits;
		expect(large / small).toBeLessThan(5);
	});

	it("文档稍变大，计算量变化很小", () => {
		const a = measure(layered(8)).visits;
		const b = measure(layered(9)).visits;
		expect(b / a).toBeLessThan(1.5);
	});

	it("文档较大时结果照常", () => {
		const { demand } = measure(layered(16));
		expect(demand.get("agent-a")?.length).toBe(17);
	});

	it("很大的场景：计算量到上限就停，这台 Agent 不给提醒", () => {
		const { demand, visits } = measure(clique(22));
		expect(visits).toBeLessThanOrEqual(SLOT_VISITS_MAX + 1);
		expect(demand.size).toBe(0);
	});

	it("规模不大的场景：照常给出结果", () => {
		const { demand, visits } = measure(clique(6));
		expect(visits).toBeLessThan(SLOT_VISITS_MAX);
		expect(demand.get("agent-a")).toHaveLength(7);
	});
});

/** 另一种写法，用于对照。 */
function reference(
	plan: RunPlan,
	defaultAgent: string | undefined,
	agent: string,
	chainId: string,
	running: ReadonlySet<string>,
): string[] {
	const chain = chainId === plan.main.entry.id ? plan.main : plan.chains.get(chainId);
	if (!chain) return [];
	const inside = new Set([...running, chainId]);
	const active = new Map<string, string[]>();
	let worst: string[] = [];
	for (const node of chain.nodes) {
		if (node.kind === "async") {
			const subflow = plan.dispatch.get(node.id);
			if (subflow !== undefined && !inside.has(subflow)) {
				active.set(subflow, reference(plan, defaultAgent, agent, subflow, inside));
			}
		} else if (node.kind === "stop_subflow" && node.subflow !== undefined) {
			active.delete(node.subflow);
		}
		const here = new Set<string>();
		if (
			node.kind === "package" &&
			dispatchAgentOf({ default_agent: defaultAgent }, node) === agent
		) {
			here.add(chainId);
		}
		for (const chains of active.values()) for (const id of chains) here.add(id);
		if (here.size > worst.length) worst = [...here];
	}
	return worst;
}

describe("slotDemand 的结果和另一种写法一致", () => {
	const cases: Array<[string, RunPlan]> = [
		["情形一", layered(6)],
		["情形二", clique(5)],
		[
			"情形三",
			planOf(
				[
					[entry, spawn("go"), echo("a")],
					[sub("s1"), spawn("again"), echo("x")],
				],
				[
					["go", "s1"],
					["again", "s1"],
				],
			),
		],
		[
			"情形四",
			planOf(
				[
					[entry, spawn("go"), echo("a")],
					[sub("s1"), spawn("a12"), spawn("a1o"), stop("halt", "o"), echo("x1")],
					[sub("s2"), spawn("a21"), spawn("a2o"), echo("x2")],
					[sub("o"), echo("po")],
				],
				[
					["go", "s1"],
					["a12", "s2"],
					["a1o", "o"],
					["a21", "s1"],
					["a2o", "o"],
				],
			),
		],
	];
	it.each(cases)("%s", (_name, plan) => {
		const expected = new Map<string, readonly string[]>();
		const agents = new Set<string>();
		for (const chain of [plan.main, ...plan.chains.values()]) {
			for (const node of chain.nodes) {
				const agent =
					node.kind === "package" ? dispatchAgentOf({ default_agent: "agent-a" }, node) : undefined;
				if (agent !== undefined) agents.add(agent);
			}
		}
		for (const agent of agents) {
			const worst = reference(plan, "agent-a", agent, plan.main.entry.id, new Set());
			if (worst.length > 0) expected.set(agent, worst);
		}
		expect(slotDemand(plan, "agent-a")).toEqual(expected);
	});
});
