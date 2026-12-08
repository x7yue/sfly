// 排链：场景文档有问题时，每个问题只报一次；文档变大，排链依然正常完成。
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { chainsForReading, planRun } from "../src/engine/chain.js";

function shared(starts: number, tail: number): StoredOrchestrationDocument {
	const nodes: Record<string, unknown>[] = [{ id: "entry", kind: "entry", params: [] }];
	const edges: Record<string, unknown>[] = [];
	for (let i = 0; i < starts; i++) {
		nodes.push({ id: `s${i}`, kind: "subflow_entry", name: `子流程${i}` });
		edges.push({ from: `s${i}`, to: "t0", kind: "chain" });
	}
	for (let i = 0; i < tail; i++) {
		nodes.push({ id: `t${i}`, kind: "package", package: "stub", node: "echo", inputs: {} });
		if (i > 0) edges.push({ from: `t${i - 1}`, to: `t${i}`, kind: "chain" });
	}
	edges.push({ from: "entry", to: "t0", kind: "chain" });
	return { nodes, edges, packages: { stub: "1.0.0" } } as unknown as StoredOrchestrationDocument;
}

function errorsOf(doc: StoredOrchestrationDocument): string[] {
	const plan = planRun(doc);
	if (!("errors" in plan)) throw new Error("应该有问题");
	return plan.errors;
}

describe("排链：场景文档有问题时", () => {
	it("文档变大，排链依然正常完成", () => {
		const small = errorsOf(shared(20, 20));
		const large = errorsOf(shared(80, 80));
		expect(large.length / small.length).toBeLessThan(5);
	});

	it("每个问题只报一次，别的问题照常报", () => {
		const errors = errorsOf(shared(6, 5));
		for (let i = 0; i < 5; i++) {
			expect(errors.filter((e) => e.startsWith(`node t${i}: no agent selected`))).toHaveLength(1);
			expect(
				errors.filter((e) => e.startsWith(`node t${i}: package stub has no locked`)),
			).toHaveLength(0);
		}
		expect(
			errors.filter((e) => e === "node t0 has more than one incoming chain edge"),
		).toHaveLength(1);
	});
});

/** 入口和一个子流程入口用了同一个 ID，各自往后的链没有别的问题。 */
function sameIdStarts(agent: string | undefined): StoredOrchestrationDocument {
	return {
		...(agent ? { default_agent: agent } : {}),
		nodes: [
			{ id: "x", kind: "entry", params: [] },
			{ id: "x", kind: "subflow_entry", name: "子流程" },
			{ id: "p1", kind: "package", package: "stub", node: "echo", inputs: {} },
			{ id: "p2", kind: "package", package: "stub", node: "echo", inputs: {} },
		],
		edges: [
			{ from: "x", to: "p1", kind: "chain" },
			{ from: "p1", to: "p2", kind: "chain" },
		],
		packages: { stub: "1.0.0" },
	} as unknown as StoredOrchestrationDocument;
}

describe("排链：两个起点的 ID 相同", () => {
	it("各自的链没有别的问题时，照常排出链", () => {
		const doc = sameIdStarts("agent-a");
		const plan = planRun(doc);
		if ("errors" in plan) throw new Error(plan.errors.join("; "));
		expect(plan.main.nodes.map((n) => n.id)).toEqual(["x", "p1", "p2"]);
		const reading = chainsForReading(doc);
		expect(reading?.get("x")?.map((n) => n.id)).toEqual(["x", "p1", "p2"]);
		// ID 相同的起点，后写的那个起点的链。
		expect(reading?.get("x")?.[0]?.kind).toBe("subflow_entry");
		expect(plan.chains.get("x")?.nodes.map((n) => n.id)).toEqual(["x", "p1", "p2"]);
	});

	it("链上有问题时，照常被拒", () => {
		const plan = planRun(sameIdStarts(undefined));
		expect("errors" in plan).toBe(true);
		expect(chainsForReading(sameIdStarts(undefined))).toBeUndefined();
	});
});
