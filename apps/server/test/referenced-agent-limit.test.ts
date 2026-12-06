import { MAX_AGENT_INPUTS } from "@sfly/orchestration";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemClock } from "../src/clock.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { createAssignContent } from "../src/engine/assign-content.js";
import type { PackageNode } from "../src/engine/chain.js";
import { resolveReferencedAgents } from "../src/engine/referenced-agents.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { packageMetadata } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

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
const values = (count: number): Record<string, unknown> =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, `ghost-${i}`]));

describe("派发：引用的 Agent 个数上限", () => {
	let cp: TestControlPlane;
	let database: Database;
	const signed: string[] = [];

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			for (const [name, count] of [
				["historical-wide", 100],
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
		database = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await database.close();
		await cp.close();
	});

	const content = createAssignContent(
		{
			packageArchiveUrl: () => "http://sfly.test/archive",
			artifactUploadUrl: () => "http://sfly.test/upload",
			artifactLimitBytes: 5000,
		},
		{
			peers: {
				forTask: (_t: unknown, _p: string, caller: string, target: string) => {
					signed.push(`${caller}->${target}`);
					return "ticket";
				},
			},
			clock: systemClock,
		},
	);
	const node = (pkg: string, inputs: Record<string, unknown>): PackageNode => ({
		id: "w1",
		kind: "package",
		display_name: "清洗",
		always: false,
		package: pkg,
		node: "wide",
		inputs,
	});
	const assign = (pkg: string, inputs: Record<string, unknown>) =>
		database.db.transaction((tx) =>
			content(tx, {
				task: { id: "task-1", attempt: 1, runId: "run-1" },
				project: DEFAULT_PROJECT,
				node: node(pkg, inputs),
				packageVersion: "1.0.0",
				scope: { params: {}, earlierOutputs: new Map() },
				target: { name: "runner", info: { agent_version: "1.2.0" } },
			}),
		);

	it("填的 Agent 超过上限：config_error，只说节点和上限，不带名字，不签票据", async () => {
		const result = await assign("historical-wide", values(MAX_AGENT_INPUTS + 1));
		expect(result).toMatchObject({
			ok: false,
			kind: "config_error",
			message: `节点 清洗（w1） 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`,
			// 量过的输入字节数交给一轮的累计。
			inputsBytes: Buffer.byteLength(JSON.stringify(values(MAX_AGENT_INPUTS + 1))),
		});
		expect(signed).toEqual([]);
	});

	it("填得再多也是同一个回答", async () => {
		const result = await assign("historical-wide", values(100));
		expect(result).toMatchObject({ ok: false, kind: "config_error" });
		expect((result as { message: string }).message).not.toContain("ghost");
	});

	it("正好上限个：过了个数这一关，由后面按注册情况回答", async () => {
		const result = await assign("exact-wide", values(MAX_AGENT_INPUTS));
		expect(result).toMatchObject({ ok: false, kind: "config_error" });
		expect((result as { message: string }).message).not.toContain("超过上限");
	});

	it("声明得多但填的不多：按填的个数算，不拦", async () => {
		const result = await assign("historical-wide", { a1: "x", a2: "y" });
		expect(result).toMatchObject({ ok: false, kind: "config_error" });
		expect((result as { message: string }).message).not.toContain("超过上限");
	});

	it("解析引用的 Agent 的函数自己也拒绝超限的：不查库", async () => {
		const result = await database.db.transaction((tx) =>
			resolveReferencedAgents(tx, DEFAULT_PROJECT, "w1", wide(100).inputs as never, values(100), {
				metadata: { requires_agent: undefined },
				pkg: { name: "historical-wide", version: "1.0.0" },
			}),
		);
		expect(result).toEqual({
			problems: [`节点 w1 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`],
			kind: "config_error",
		});
	});
});
