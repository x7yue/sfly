import { MAX_AGENT_INPUTS, ResolveBudget } from "@sfly/orchestration";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { createParamsCheck } from "../src/runs/preflight.js";
import { createTriggerAdmission } from "../src/runs/trigger-admission.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { packageMetadata } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const agent = { type: "string", "x-sfly-type": "agent" };
const wide = (count: number) => ({
	name: "wide",
	title: "宽",
	entry: "demo.nodes:wide",
	inputs: {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, agent])),
	},
	outputs: { type: "object", properties: {} },
});
const documentOf = (pkg: string) => ({
	default_agent: "runner",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "src", type: "string" }] },
		{ id: "w", kind: "package", package: pkg, node: "wide", inputs: { a0: "${{ params.src }}" } },
	],
	edges: [{ from: "entry", to: "w", kind: "chain" }],
	packages: { [pkg]: "1.0.0" },
});

describe("触发时的参数检查（paramsCheck）：声明的「Agent」类型输入个数", () => {
	let cp: TestControlPlane;
	let database: ReturnType<typeof openDatabase>;
	let runner: FakeAgent;
	let wideId: string;
	let exactId: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		runner = await FakeAgent.connect(cp.grpcUrl, { name: "runner" });
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			for (const [name, count] of [
				["historical-wide", MAX_AGENT_INPUTS * 2],
				["exact-wide", MAX_AGENT_INPUTS],
			] as const) {
				await client.query(
					`insert into node_packages (name, version, project_id, metadata, file_path, sha256, size, published_at)
					 values ($1, '1.0.0', 'public', $2, $3, 'ffff', 1, now())`,
					[
						name,
						JSON.stringify(packageMetadata({ name, version: "1.0.0", nodes: [wide(count)] })),
						`packages/${name}/1.0.0.sflypkg`,
					],
				);
			}
		} finally {
			await client.end();
		}
		wideId = await api.orchestrationWith(documentOf("historical-wide"), "宽");
		exactId = await api.orchestrationWith(documentOf("exact-wide"), "刚好");
		database = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await database.close();
		await runner.disconnect();
		await cp.close();
	});

	const admit = (id: string, src: string) => {
		const admission = createTriggerAdmission({
			preflight: async () => [],
			paramsCheck: createParamsCheck(),
			secrets: { values: async () => new Map() },
		});
		return database.db.transaction((tx) =>
			admission(tx, id, { params: { src } }, new ResolveBudget(1 << 24)),
		);
	};

	it("声明超过上限的节点包：触发被拒，问题带 agent_inputs_too_many 和节点，不带参数值", async () => {
		const outcome = await admit(wideId, "ghost-agent");
		expect(outcome).toMatchObject({ ok: false, status: 400 });
		const text = JSON.stringify(outcome);
		expect(text).toContain("agent_inputs_too_many");
		expect(text).toContain(`${MAX_AGENT_INPUTS}`);
		expect(text).not.toContain("ghost-agent");
	});

	it("超限时不再按声明的输入逐个查 Agent：问题里只有这一条", async () => {
		const outcome = (await admit(wideId, "ghost-agent")) as {
			ok: false;
			problems?: unknown[];
			details?: unknown[];
		};
		const text = JSON.stringify(outcome);
		expect(text).not.toContain("没有注册");
		expect(text.match(/agent_inputs_too_many/g)).toHaveLength(1);
	});

	it("正好上限个：没有这一条问题，由后面的检查回答", async () => {
		const outcome = await admit(exactId, "ghost-agent");
		expect(JSON.stringify(outcome)).not.toContain("agent_inputs_too_many");
	});
});
