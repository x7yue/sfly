// 触发前检查：按节点找它在节点包里的类型；文档变大时依然正常完成，每个类型名最多读一次。
import { ResolveBudget } from "@sfly/orchestration";
import type { PackageMetadata } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import type { ChainPlan } from "../src/engine/chain.js";
import { paramInputTypeProblems } from "../src/runs/param-input-type.js";

function typesOf(count: number) {
	const reads = { names: 0 };
	const nodes = Array.from({ length: count }, (_, i) => ({
		get name() {
			reads.names++;
			return `n${i}`;
		},
		inputs: { properties: { x: { type: "integer" } }, required: [] },
		outputs: [],
	}));
	return { reads, nodes: nodes as unknown as PackageMetadata["nodes"] };
}

function chainOf(count: number): ChainPlan {
	const nodes = Array.from({ length: count }, (_, i) => ({
		id: `p${i}`,
		kind: "package",
		package: "stub",
		node: `n${i}`,
		inputs: { x: "${{ params.n }}" },
	}));
	return {
		entry: { id: "entry", kind: "entry", params: [] },
		nodes,
	} as unknown as ChainPlan;
}

function namesRead(count: number): number {
	const { reads, nodes } = typesOf(count);
	const chain = chainOf(count);
	const problems = paramInputTypeProblems(
		chain,
		[{ chain, params: { n: 8.5 }, source: "取自入口参数" }],
		new Map([["stub", { nodes }]]),
		{ preset: null, given: new Set(["n"]) },
		new ResolveBudget(1 << 20),
	);
	// 每个节点各有一条说明（检查确实做了）。
	expect(problems).toHaveLength(count);
	return reads.names;
}

describe("触发前检查：节点类型的查找", () => {
	it("文档变大，检查依然正常完成", () => {
		const small = namesRead(100);
		const large = namesRead(400);
		expect(large / small).toBeLessThan(5);
	});

	it("每个节点类型的名字最多读一次", () => {
		expect(namesRead(200)).toBeLessThanOrEqual(200);
	});
});
