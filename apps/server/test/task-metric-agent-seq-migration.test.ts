// 迁移 task_metric_agent_seq（#1166 A1）：任务表加一列指标水位，可空。升级之前的任务行没有水位（null），
// 读出来按 0 算：升级之后第一批发来的指标照常收下并写进去，不会因为缺这一列被当成「已经收过」。
// 模拟旧库：先按现状派发一个任务，停机时把这一列以及 0061 起之后的迁移记录去掉，再用截断到 0061 的迁移目录重启
// （只重跑 0061；之后迁移加的列已经在库里，不受后续新增迁移影响）。
import { cp as copy, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { makeTempDir } from "./support/temp-dir.js";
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

		// 停机期间退回 0061 迁移之前的样子：去掉这一列，去掉 0061 及之后的迁移记录，再用截断到 0061 的迁移目录重启
		// （只重跑 0061，不碰之后新增的迁移列）。
		const migrationsUpTo0061 = await makeTempDir("sfly-mig-0061-");
		try {
			await copy(defaultMigrationsDir, migrationsUpTo0061, { recursive: true });
			const journalPath = join(migrationsUpTo0061, "meta", "_journal.json");
			const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
				entries: Array<{ idx: number; tag: string; when: number }>;
			};
			const entry = journal.entries.find((e) => e.tag === "0061_task_metric_agent_seq");
			if (!entry) throw new Error("未在 _journal.json 中找到 0061_task_metric_agent_seq");
			journal.entries = journal.entries.filter((e) => e.idx <= entry.idx);
			await writeFile(journalPath, JSON.stringify(journal));

			await cp.restart(
				async () => {
					const client = new pg.Client({ connectionString: cp.database.url });
					await client.connect();
					try {
						await client.query('alter table "tasks" drop column "metric_agent_seq"');
						await client.query("delete from drizzle.__drizzle_migrations where created_at >= $1", [
							entry.when,
						]);
						// 迁移还没跑过：这一列确实不在了（这条测试没有在空转）。
						await expect(
							client.query("select metric_agent_seq from tasks limit 1"),
						).rejects.toThrow(/metric_agent_seq/);
					} finally {
						await client.end();
					}
				},
				{ migrationsDir: migrationsUpTo0061 },
			);
		} finally {
			await rm(migrationsUpTo0061, { recursive: true, force: true });
		}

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
