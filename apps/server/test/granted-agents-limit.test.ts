import { MAX_AGENT_INPUTS } from "@sfly/orchestration";
import type { PackageMetadata, StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { staticAgentUses } from "../src/runs/granted-agents.js";

const agent = { type: "string", "x-sfly-type": "agent" };
const typeWith = (count: number) =>
	({
		nodes: [
			{
				name: "wide",
				inputs: {
					type: "object",
					properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, agent])),
				},
			},
		],
	}) as unknown as Pick<PackageMetadata, "nodes">;
const doc = {
	default_agent: "runner",
	packages: { demo: "1.0.0" },
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{
			id: "w",
			kind: "package",
			package: "demo",
			node: "wide",
			inputs: { a0: "other-a", a1: "other-b" },
		},
	],
	edges: [],
} as unknown as StoredOrchestrationDocument;

describe("会话勾选检查用到的 Agent：节点类型的「Agent」类型的输入超过上限", () => {
	it("没超：节点派发到的 Agent 和输入里选的都算", () => {
		const uses = staticAgentUses(doc, new Map([["demo", typeWith(MAX_AGENT_INPUTS)]]));
		expect(uses.map((u) => u.agent)).toEqual(["runner", "other-a", "other-b"]);
	});

	it("超了：只算节点派发到的 Agent，不展开输入（超限由别处拒绝）", () => {
		const uses = staticAgentUses(doc, new Map([["demo", typeWith(MAX_AGENT_INPUTS + 1)]]));
		expect(uses.map((u) => u.agent)).toEqual(["runner"]);
	});
});
