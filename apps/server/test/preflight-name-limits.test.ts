// 触发时按入口参数的实际值检查，问题很多、名字和类型很长时：拒绝触发的响应大小有上限，
// 每一个名字、类型在说明里只留前面一段。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { bytesOf } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LONG = 5_000;

function documentOf(pkg: string, inputs: string[], nodeCount: number, longNodes: boolean) {
	const nodes: Record<string, unknown>[] = [
		{ id: "entry", kind: "entry", params: [{ name: "a", type: "string" }] },
	];
	const edges: Record<string, unknown>[] = [];
	let previous = "entry";
	for (let i = 0; i < nodeCount; i++) {
		nodes.push({
			id: longNodes ? `p${"n".repeat(LONG)}${i}` : `p${i}`,
			kind: "package",
			package: pkg,
			node: "fetch",
			inputs: Object.fromEntries(inputs.map((name) => [name, "${{ params.a }}"])),
		});
		const id = (nodes[nodes.length - 1] as { id: string }).id;
		edges.push({ from: previous, to: id, kind: "chain" });
		previous = id;
	}
	return { default_agent: "agent-a", nodes, edges, packages: { [pkg]: "1.0.0" } };
}

describe("触发时的检查：名字和类型很长", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	const agentInputs = Array.from({ length: 30 }, (_, i) => `g${i}`);
	const botInputs = Array.from({ length: 30 }, (_, i) => `b${i}`);
	const choices = Array.from({ length: 2000 }, (_, i) => `choice${i}`);
	const typedInputs = Array.from({ length: 25 }, (_, i) => `n${i}`);

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		const declared = (inputs: string[], schema: Record<string, unknown>) => ({
			outputs: ["body"],
			inputs: { properties: Object.fromEntries(inputs.map((name) => [name, schema])) },
		});
		await publishPackage(cp, "agents", "1.0.0", {
			fetch: declared(agentInputs, { type: "string", "x-sfly-type": "agent" }),
		});
		await publishPackage(cp, "bots", "1.0.0", {
			fetch: declared(botInputs, { type: "string", "x-sfly-type": "feishu_bot" }),
		});
		await publishPackage(cp, "typed", "1.0.0", {
			fetch: declared(typedInputs, { enum: choices }),
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);
	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	interface Case {
		name: string;
		pkg: string;
		inputs: string[];
		nodeCount: number;
		longNodes: boolean;
		maxRatio: number;
		value: unknown;
		code: string;
	}
	const cases: Case[] = [
		{
			name: "情形一",
			pkg: "agents",
			inputs: agentInputs,
			nodeCount: 50,
			longNodes: true,
			maxRatio: 3,
			value: "ghost",
			code: "agent_input_not_registered",
		},
		{
			name: "情形二",
			pkg: "bots",
			inputs: botInputs,
			nodeCount: 50,
			longNodes: true,
			maxRatio: 3,
			value: "ghost",
			code: "feishu_bot_not_registered",
		},
		{
			name: "情形三",
			pkg: "typed",
			inputs: typedInputs,
			nodeCount: 25,
			longNodes: false,
			maxRatio: 60,
			value: "none",
			code: "param_input_type_mismatch",
		},
		{
			name: "情形四",
			pkg: "typed",
			inputs: typedInputs,
			nodeCount: 50,
			longNodes: true,
			maxRatio: 6,
			value: "none",
			code: "param_input_type_mismatch",
		},
	];
	for (const { name, pkg, inputs, nodeCount, longNodes, maxRatio, value, code } of cases) {
		it(`${name}：拒绝触发，问题合并成摘要，响应大小有上限`, async () => {
			const document = documentOf(pkg, inputs, nodeCount, longNodes);
			const id = await api.orchestrationWith(document, `名字很长 ${code}`);
			const res = await api.trigger(id, { a: value });
			const text = await res.text();
			expect(res.status, text.slice(0, 300)).toBe(400);
			const { error } = JSON.parse(text) as {
				error: { details: { code: string; node_id?: string; message: string }[] };
			};
			const first = (document.nodes[1] as { id: string }).id;
			const mine = error.details.filter((p) => p.code === code && p.node_id === first);
			// 同一个节点上同一种问题只逐条列到上限，其余合并成一条。
			expect(mine).toHaveLength(21);
			expect(bytesOf(error.details.map((p) => p.message)) / bytesOf(document)).toBeLessThanOrEqual(
				maxRatio,
			);
		}, 120_000);
	}
});
