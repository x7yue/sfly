// 排链：场景文档有问题时，每个问题只报一次；文档变大，排链依然正常完成。
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { planRun } from "../src/engine/chain.js";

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
