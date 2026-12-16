// 迁移 task_metric_agent_seq（#1166 A1）：任务表加一列指标水位，可空。升级之前的任务行没有水位（null），
// 读出来按 0 算：升级之后第一批发来的指标照常收下并写进去，不会因为缺这一列被当成「已经收过」。
// 模拟旧库：先按现状派发一个任务，停机时把这一列和这条迁移的记录去掉（等于迁移之前的库），再按全部迁移启动。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "work", kind: "package", package: "stub", node: "work" },
	],
	edges: [{ from: "entry", to: "work", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
/** 汇报点的 Unix 秒（控制面时间第 1–120 秒）。 */
const at = (s: number) => Date.parse("2026-01-01T00:00:00Z") / 1000 + s;

describe("升级：任务的指标水位列（#1166）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	const query = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(text, params)).rows as T[];
		} finally {
			await client.end();
		}
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", {
			work: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("升级前的任务行没有水位，升级后按 0 算：序号 1 的一批照常收下", async () => {
		const agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", telemetryAcks: true },
			{ clock: cp.clock },
		);
		agents.push(agent);
		const task: AssignedTask = await api
			.triggerOk(await api.orchestrationWith(DOC))
			.then(() => agent.nextAssign());
		await agent.disconnect();
		agents.splice(0);

		// 停机期间退回迁移之前的样子：去掉这一列，也去掉这条迁移的记录（重启时它会再跑一遍）。
		await cp.restart(async () => {
			const client = new pg.Client({ connectionString: cp.database.url });
			await client.connect();
			try {
				await client.query('alter table "tasks" drop column "metric_agent_seq"');
				await client.query(
					"delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)",
				);
				// 迁移还没跑过：这一列确实不在了（这条测试没有在空转）。
				await expect(client.query("select metric_agent_seq from tasks limit 1")).rejects.toThrow(
					/metric_agent_seq/,
				);
			} finally {
				await client.end();
			}
		});

		const [row] = await query<{ seq: string | null }>(
			"select metric_agent_seq::text as seq from tasks where id = $1",
			[task.taskId],
		);
		expect(row?.seq).toBeNull();

		// 升级后任务还在跑：重新连上，发一整段点（120 个）。null 按 0 算，序号 1 收下、写进水位。
		const again = await FakeAgent.connect(
			cp.grpcUrl,
			{
				name: "agent-a",
				telemetryAcks: true,
				runningTasks: [{ taskId: task.taskId, attempt: task.attempt, started: true }],
			},
			{ clock: cp.clock },
		);
		agents.push(again);
		again.send({
			case: "metrics",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				seq: 1n,
				points: Array.from({ length: 120 }, (_, i) => ({
					name: "tps",
					timeUnixS: BigInt(at(i + 1)),
					monotonicMs: again.monotonicAt(at(i + 1) * 1000),
					value: 1,
					min: 1,
					max: 1,
				})),
			},
		});
		await again.sync();
		const [watermark] = await query<{ seq: string | null }>(
			"select metric_agent_seq::text as seq from tasks where id = $1",
			[task.taskId],
		);
		expect(watermark?.seq).toBe("1");
		const [series] = await query<{ points: number }>(
			"select points from metric_series where task_id = $1",
			[task.taskId],
		);
		expect(series?.points).toBe(120);
	});
});
