// 已经发布的、「Agent」类型的输入超过上限的包版本（发布时拒绝之前留下的）：使用它的场景保存时有警告、
// 触发前的预检阻断、触发被拒绝；声明正好在上限上的照常。

import { MAX_AGENT_INPUTS } from "@sfly/orchestration";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_AGENT_VERSION } from "../src/agents/min-agent-version.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { packageMetadata } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface Problem {
	code: string;
	message: string;
	node_id?: string;
}

const agent = { type: "string", "x-sfly-type": "agent" };
const wide = (count: number) => ({
	name: "wide",
	title: "wide",
	entry: "demo.nodes:wide",
	inputs: {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, agent])),
	},
	outputs: { type: "object", properties: {} },
});
const document = (pkg: string, inputs: Record<string, unknown>) => ({
	default_agent: "runner",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "w", kind: "package", package: pkg, node: "wide", inputs },
	],
	edges: [{ from: "entry", to: "w", kind: "chain" }],
	packages: { [pkg]: "1.0.0" },
});
const message = `节点 w 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`;

describe("场景用到的节点类型的「Agent」类型的输入超过上限", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let runner: FakeAgent;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		runner = await FakeAgent.connect(cp.grpcUrl, { name: "runner" });
		// 版本太旧的已注册 Agent：能连上控制面（不低于 MIN_AGENT_VERSION），但不满足 strict-wide 的 requires_agent。
		await (
			await FakeAgent.connect(cp.grpcUrl, { name: "old-agent", agentVersion: MIN_AGENT_VERSION })
		).close();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			for (const [name, count] of [
				["historical-wide", 100],
				["exact-wide", MAX_AGENT_INPUTS],
				["strict-wide", 100],
			] as const) {
				await client.query(
					`insert into node_packages (name, version, project_id, metadata, file_path, sha256, size, published_at)
					 values ($1, '1.0.0', 'public', $2, $3, 'ffff', 1, now())`,
					[
						name,
						JSON.stringify(
							packageMetadata({
								name,
								version: "1.0.0",
								...(name === "strict-wide" && { requires_agent: ">0.5.0" }),
								nodes: [wide(count)],
							}),
						),
						`packages/${name}/1.0.0.sflypkg`,
					],
				);
			}
		} finally {
			await client.end();
		}
	});
	afterAll(async () => {
		await runner.disconnect();
		await cp.close();
	});

	const save = async (doc: unknown) => {
		const id = await api.createOrchestration("t");
		const res = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document: doc,
		});
		expect(res.status).toBe(201);
		const { warnings } = (await res.json()) as { warnings: Problem[] };
		return { id, warnings: warnings.filter((w) => w.code.startsWith("agent_")) };
	};
	const preflight = async (id: string) =>
		(await api.getJson<{ problems: Problem[] }>(`/orchestrations/${id}/preflight`)).problems;

	it("保存时警告，预检阻断，触发被拒绝；说明只有节点和上限，没有填的 Agent 名", async () => {
		const { id, warnings } = await save(
			document(
				"historical-wide",
				Object.fromEntries([
					["a0", "ghost"],
					["a1", "ghost2"],
				]),
			),
		);
		const expected = { code: "agent_inputs_too_many", message, node_id: "w" };
		expect(warnings).toEqual([expected]);
		expect(await preflight(id)).toEqual([expected]);
		const res = await api.trigger(id);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { message: string } }).error.message).toBe(message);
	});

	it("包声明了 requires_agent：预检也不逐个检查引用的 Agent（版本太旧的也不单独报），只有超限这一条", async () => {
		const { id } = await save(
			document(
				"strict-wide",
				Object.fromEntries([
					["a0", "old-agent"],
					["a1", "ghost"],
				]),
			),
		);
		expect(await preflight(id)).toEqual([{ code: "agent_inputs_too_many", message, node_id: "w" }]);
	});

	it("正好在上限上：不报超限", async () => {
		const { id, warnings } = await save(document("exact-wide", {}));
		expect(warnings).toEqual([]);
		expect((await preflight(id)).some((p) => p.code === "agent_inputs_too_many")).toBe(false);
	});
});
