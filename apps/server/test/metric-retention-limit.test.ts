// 指标的清理（删过期的分区、判定过期的运行）暂时做不了时，这一轮什么都不改、留到下一轮；别处的写入不会因此被长时间挡住。
// 清理用自己的时钟和实例（控制面自己的清理用的是另一个时钟，不会到期）；用另外的数据库连接占着分区或运行，做出暂时做不了的情况。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { lockMetricWrite, MetricRetention } from "../src/metrics/metric-retention.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "load", kind: "package", package: "bench", node: "load" },
	],
	edges: [{ from: "entry", to: "load", kind: "chain" }],
	packages: { bench: "1.0.0" },
};
const LIMIT_MS = 1_000;
const OLD_PARTITION = "metric_segments_20260101";

/** 一个控制面、一个假 Agent 和自己的数据库连接；每组用例各用一套（分区删了就没有了）。 */
function useEnvironment() {
	const env = {} as {
		cp: Awaited<ReturnType<typeof startTestControlPlane>>;
		agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
		database: ReturnType<typeof openDatabase>;
	};
	beforeAll(async () => {
		env.cp = await startTestControlPlane({ leaseMs: 400 * 86_400_000 });
		await publishPackage(env.cp, "bench", "1.0.0", {
			load: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
		env.agent = await FakeAgent.connect(
			env.cp.grpcUrl,
			{ name: "agent-a", slots: 8 },
			{ clock: env.cp.clock },
		);
		env.database = openDatabase(env.cp.database.url, () => {});
	}, 90_000);
	afterAll(async () => {
		await env.database?.close();
		await env.agent?.disconnect();
		await env.cp?.close();
	});
	const postponed: number[] = [];

	/** 清理的实例：时钟在 2026-02-15，2026-01-01 的分区和结束在那一天的运行都已过期。 */
	const retention = () =>
		new MetricRetention({
			db: env.database.db,
			clock: new ManualClock("2026-02-15T00:00:00.000Z"),
			sweepWaitMs: LIMIT_MS,
			onPostponed: () => postponed.push(Date.now()),
		});
	const partitions = async () =>
		(
			await env.database.pool.query(
				`select c.relname as name from pg_inherits i
					join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
				where p.relname = 'metric_segments'`,
			)
		).rows.map((r) => r.name as string);
	const purgedAt = async (runId: string) =>
		(await env.database.pool.query("select metrics_purged_at from runs where id = $1", [runId]))
			.rows[0].metrics_purged_at as Date | null;
	const summaries = async (runId: string) =>
		(
			await env.database.pool.query(
				"select count(*)::int as n from metric_series where run_id = $1",
				[runId],
			)
		).rows[0].n as number;
	const summaryView = async (runId: string) =>
		(await (await env.cp.fetch(`/runs/${runId}/metrics/summary`)).json()) as { expired: boolean };

	/** 一个运行，上报一个指标点并成功结束：2026-01-01 的分区里有它的数据，摘要也写好了。 */
	const finishedRun = async () => {
		const api = new ApiClient(env.cp);
		const runId = await api.triggerOk(await api.orchestrationWith(DOC));
		const task = await env.agent.nextAssign();
		env.agent.metrics(task, [["tps", Math.floor(env.cp.clock.now().getTime() / 1000) + 1, 10]]);
		await env.agent.succeed(task);
		await eventually(async () => expect(await summaries(runId)).toBeGreaterThan(0));
		return runId;
	};
	const client = async () => {
		const c = new pg.Client({ connectionString: env.cp.database.url });
		await c.connect();
		return c;
	};
	return {
		env,
		postponed,
		retention,
		partitions,
		purgedAt,
		summaries,
		summaryView,
		finishedRun,
		client,
	};
}

describe("指标清理暂时做不了", () => {
	const t = useEnvironment();

	it("要删的分区暂时用不了：这一轮什么都没改，留到下一轮；别处的写入不被长时间挡住；之后的下一轮做完", async () => {
		const runId = await t.finishedRun();
		expect(await t.partitions()).toContain(OLD_PARTITION);
		const reader = await t.client();
		await reader.query("begin");
		await reader.query(`select count(*) from ${OLD_PARTITION}`);
		const before = t.postponed.length;
		try {
			const sweeping = t.retention().sweep();
			// 清理这时在等，写入也要等，但时间有限。
			await new Promise((resolve) => setTimeout(resolve, 200));
			const started = Date.now();
			await t.env.database.db.transaction(async (tx) => {
				await tx.execute(sql`select set_config('lock_timeout', '30s', true)`);
				await lockMetricWrite(tx, runId, false);
			});
			expect(Date.now() - started).toBeLessThan(LIMIT_MS + 3_000);
			await sweeping;
			expect(t.postponed.length).toBe(before + 1);

			expect(await t.partitions()).toContain(OLD_PARTITION);
			expect(await t.purgedAt(runId)).toBeNull();
			expect(await t.summaries(runId)).toBeGreaterThan(0);
			expect((await t.summaryView(runId)).expired).toBe(false);
		} finally {
			await reader.query("rollback");
			await reader.end();
		}

		await t.retention().sweep();
		expect(t.postponed.length).toBe(before + 1);
		expect(await t.partitions()).not.toContain(OLD_PARTITION);
		expect(await t.purgedAt(runId)).not.toBeNull();
		expect(await t.summaries(runId)).toBe(0);
		expect((await t.summaryView(runId)).expired).toBe(true);
	}, 60_000);
});

describe("指标清理遇到正被占用的运行", () => {
	const t = useEnvironment();

	it("有一个运行正被占用：这一批什么都不做（连同没被占用的运行、要删的分区），马上返回；之后的下一轮做完", async () => {
		const held = await t.finishedRun();
		const free = await t.finishedRun();
		const holder = await t.client();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for no key update", [held]);
		const before = t.postponed.length;
		try {
			const started = Date.now();
			await t.retention().sweep();
			expect(Date.now() - started).toBeLessThan(LIMIT_MS - 200); // 马上返回
			expect(t.postponed.length).toBe(before);
			expect(await t.partitions()).toContain(OLD_PARTITION);
			for (const runId of [held, free]) {
				expect(await t.purgedAt(runId)).toBeNull();
				expect(await t.summaries(runId)).toBeGreaterThan(0);
			}
		} finally {
			await holder.query("rollback");
			await holder.end();
		}

		await t.retention().sweep();
		expect(await t.partitions()).not.toContain(OLD_PARTITION);
		for (const runId of [held, free]) {
			expect(await t.purgedAt(runId)).not.toBeNull();
			expect(await t.summaries(runId)).toBe(0);
		}
	}, 60_000);
});
