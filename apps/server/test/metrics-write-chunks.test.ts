import { metricsApi, type RunMetricSummary } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { purgeRunMetrics } from "../src/metrics/metric-retention.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LEASE_MS = 60_000;
const at = (s: number) => Date.UTC(2026, 0, 1) / 1000 + s;

const ORCHESTRATION = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "load", kind: "package", package: "bench", node: "load" },
	],
	edges: [{ from: "entry", to: "load", kind: "chain" }],
	packages: { bench: "1.0.0" },
};

describe("指标写入", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	const clients: pg.Client[] = [];
	const closers: Array<() => Promise<void>> = [];

	const connectDb = async (): Promise<pg.Client> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		clients.push(client);
		return client;
	};
	const clock = () => cp.clock as ManualClock;

	const boot = async (options: { metricLimitBytes?: number } = {}) => {
		cp = await startTestControlPlane({ leaseMs: LEASE_MS, ...options });
		api = new ApiClient(cp);
		await publishPackage(cp, "bench", "1.0.0", {
			load: {
				outputs: [],
				metrics: [
					{ name: "tps", unit: "req/s", kind: "gauge" },
					{ name: "conn", unit: "", kind: "gauge", labels: ["h"] },
				],
			},
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
	};
	beforeEach(() => boot());
	afterEach(async () => {
		await agent.disconnect();
		await Promise.all(
			clients.splice(0).map(async (c) => {
				await c.query("rollback").catch(() => undefined);
				await c.end().catch(() => undefined);
			}),
		);
		await Promise.all(closers.splice(0).map((close) => close()));
		await cp.close();
	});

	const start = async () => {
		const runId = await api.triggerOk(await api.orchestrationWith(ORCHESTRATION));
		const task = await agent.nextAssign();
		await agent.started(task);
		return { runId, task };
	};
	const summary = async (runId: string): Promise<RunMetricSummary> => {
		const res = await cp.fetch(`/runs/${runId}/metrics/summary`);
		expect(res.status).toBe(200);
		return metricsApi.summary.response.parse(await res.json());
	};
	const scalar = async (db: pg.Client, text: string, params: unknown[] = []): Promise<number> =>
		Number((await db.query(text, params)).rows[0].n);
	const seriesCount = (db: pg.Client, runId: string) =>
		scalar(db, "select count(*)::int as n from metric_series where run_id = $1", [runId]);
	const taskPoints = (db: pg.Client, taskId: string) =>
		scalar(db, "select metric_points as n from tasks where id = $1", [taskId]);
	const deadlocks = (db: pg.Client) =>
		scalar(db, "select deadlocks as n from pg_stat_database where datname = current_database()");
	const waitingOn = (db: pg.Client, needle: string) =>
		scalar(
			db,
			"select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query ilike $1 and pid <> pg_backend_pid()",
			[`%${needle}%`],
		);
	const lockSeriesTable = async (): Promise<() => Promise<void>> => {
		const blocker = await connectDb();
		await blocker.query("begin");
		await blocker.query("lock table metric_series in access exclusive mode");
		return async () => {
			await blocker.query("rollback");
		};
	};

	it("没有写入停住时任务租约过期后按原规则结束", async () => {
		const { runId, task } = await start();
		agent.metrics(task, [["tps", at(1), 10]]);
		clock().advance(11_000);
		clock().advance(LEASE_MS);
		await eventually(async () => expect((await api.run(runId)).status).toBe("failed"), 3000);
	});

	it("运行更新期间指标照常写入，摘要完整", async () => {
		const { runId, task } = await start();
		agent.metrics(task, [["tps", at(1), 10]]);
		const probe = await connectDb();
		const before = await deadlocks(probe);
		const update = await connectDb();
		await update.query("begin");
		await update.query("select 1 from runs where id = $1 for update", [runId]);

		clock().advance(11_000);
		await eventually(async () => expect(await waitingOn(probe, "")).toBeGreaterThan(0));
		await update.query("select 1 from tasks where id = $1 for update", [task.taskId]);
		await update.query("commit");

		await eventually(async () => expect(await seriesCount(probe, runId)).toBe(1));
		expect(await deadlocks(probe)).toBe(before);
	});

	it("同一运行上的指标写入照常完成", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		const holder = await connectDb();
		await holder.query("begin");
		await holder.query("select pg_advisory_xact_lock_shared(1835365490, hashtext($1) & 63)", [
			runId,
		]);
		agent.metrics(task, [["tps", at(1), 10]]);
		await agent.sync();
		clock().advance(11_000);
		await eventually(async () => expect(await seriesCount(probe, runId)).toBe(1));
		await holder.query("rollback");
	});

	it("按天清理分区在进行中的指标写入完成后进行，旧分区最终被删除", async () => {
		const probe = await connectDb();
		const holder = await connectDb();
		const first = async () =>
			scalar(
				probe,
				"select count(*)::int as n from pg_class where relname = 'metric_segments_20260101'",
			);
		await eventually(async () => expect(await first()).toBe(1));
		await holder.query("begin");
		await holder.query("select pg_advisory_xact_lock_shared(1835365490, 0)");
		clock().advance(40 * 86_400_000);
		await eventually(async () => expect(await waitingOn(probe, "pg_advisory")).toBeGreaterThan(0));
		expect(await first()).toBe(1);

		await holder.query("rollback");
		await eventually(async () => expect(await first()).toBe(0));
	});

	it("指标写入进行中，运行到时间照常结束，写完后摘要完整", async () => {
		const { runId, task } = await start();
		agent.metrics(task, [["tps", at(1), 10]]);
		const probe = await connectDb();
		const before = await deadlocks(probe);
		const release = await lockSeriesTable();

		clock().advance(11_000);
		await eventually(async () =>
			expect(await waitingOn(probe, "metric_series")).toBeGreaterThan(0),
		);
		clock().advance(LEASE_MS);
		await eventually(async () => expect((await api.run(runId)).status).toBe("failed"), 3000);

		await release();
		await eventually(async () => expect(await seriesCount(probe, runId)).toBe(1));
		expect(await deadlocks(probe)).toBe(before);
	});

	const logSegments = async (db: pg.Client) => {
		await db.query(
			"create table seg_log (tx bigint, metric text, labels text, start_at timestamptz, op text)",
		);
		await db.query(`create function log_seg() returns trigger language plpgsql as $$
			begin insert into seg_log values (txid_current(), NEW.metric, NEW.labels::text, NEW.start_at, TG_OP); return NEW; end $$`);
		await db.query(
			"create trigger log_seg after insert or update on metric_segments for each row execute function log_seg()",
		);
	};
	const perTx = async (db: pg.Client): Promise<number[]> =>
		(
			await db.query(
				"select count(*)::int as n from seg_log group by tx order by min(start_at), tx",
			)
		).rows.map((r) => r.n as number);
	const segmentRows = (db: pg.Client, runId: string) =>
		scalar(db, "select count(*)::int as n from metric_segments where run_id = $1", [runId]);
	const storedPoints = (db: pg.Client, taskId: string) =>
		scalar(
			db,
			"select coalesce(sum(points), 0)::int as n from metric_segments where task_id = $1",
			[taskId],
		);
	const consistentPoints = async (db: pg.Client, runId: string, taskId: string) => {
		const stored = await storedPoints(db, taskId);
		expect(await summedPoints(db, runId)).toBe(stored);
		expect(await taskPoints(db, taskId)).toBe(stored);
		return stored;
	};
	const summedPoints = (db: pg.Client, runId: string) =>
		scalar(db, "select coalesce(sum(points), 0)::int as n from metric_series where run_id = $1", [
			runId,
		]);
	const longSeries = (
		name: string,
		points: number,
		labels: Record<string, string> = {},
		offset = 0,
	) =>
		Array.from({ length: points }, (_, i) => ({
			name,
			labels,
			timeUnixS: BigInt(at(1 + offset + i)),
			value: i,
			min: i,
			max: i,
		}));
	const SEG = 120;
	/** n 个带标签的序列（h{from}…），每个序列 points 个点，都不足一段；全部攒在内存里，等周期写入或任务结束时写出。 */
	const wide = (n: number, points: number, from = 0, offset = 0) =>
		Array.from({ length: n }, (_, i) =>
			longSeries("conn", points, { h: `h${from + i}` }, offset),
		).flat();
	const WIDE = 250;
	const PER = 50;
	const WIDE_POINTS = WIDE * PER;
	/** 一次写入里前面几段写完时的点数。 */
	const FIRST_100 = 100 * PER;
	const dueForWrite = () => clock().advance(11_000);
	const labelPoints = (db: pg.Client, runId: string, h: string) =>
		scalar(
			db,
			"select coalesce(sum(points), 0)::int as n from metric_series where run_id = $1 and labels->>'h' = $2",
			[runId, h],
		);
	const holdAtRow = async (db: pg.Client, n: number, mode: "hold" | "fail") => {
		await db.query("create sequence if not exists seg_seq");
		await db.query("select setval('seg_seq', 1, false)");
		await db.query(`create function hold_seg() returns trigger language plpgsql as $$
			begin
				if nextval('seg_seq') = ${n} then
					${mode === "hold" ? "perform pg_advisory_xact_lock(7050);" : "raise exception 'injected';"}
				end if;
				return NEW;
			end $$`);
		await db.query(
			"create trigger hold_seg before insert on metric_segments for each row execute function hold_seg()",
		);
	};

	it("大量指标点：单个序列写入完整", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await logSegments(probe);
		agent.metrics(task, longSeries("tps", 250 * SEG + 50));
		await agent.sync();
		expect(await taskPoints(probe, task.taskId)).toBe(250 * SEG);
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(250 * SEG + 50));
		expect(await seriesCount(probe, runId)).toBe(1);
		expect(Math.max(...(await perTx(probe)))).toBeLessThanOrEqual(100);
		expect(await segmentRows(probe, runId)).toBe(251);
		expect(await taskPoints(probe, task.taskId)).toBe(250 * SEG + 50);
		expect(await summedPoints(probe, runId)).toBe(250 * SEG + 50);
	});

	it("大量指标点：多个序列写入完整", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await logSegments(probe);
		agent.metrics(task, wide(WIDE, PER));
		await agent.sync();
		expect(await segmentRows(probe, runId)).toBe(0);
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(WIDE_POINTS));
		expect(await seriesCount(probe, runId)).toBe(WIDE);
		expect(await perTx(probe)).toEqual([100, 100, 50]);
		expect(await segmentRows(probe, runId)).toBe(WIDE);
		expect(await taskPoints(probe, task.taskId)).toBe(WIDE_POINTS);
		expect(await summedPoints(probe, runId)).toBe(WIDE_POINTS);
	});

	it("大量指标点：写入中途读到的摘要与点数一致，写完后全部到位", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		const gate = await connectDb();
		await holdAtRow(gate, 150, "hold");
		await gate.query("begin");
		await gate.query("select pg_advisory_xact_lock(7050)");
		agent.metrics(task, wide(WIDE, PER));
		await agent.sync();
		dueForWrite();
		await eventually(async () => expect(await segmentRows(probe, runId)).toBe(100));
		await eventually(async () =>
			expect(await waitingOn(probe, "metric_segments")).toBeGreaterThan(0),
		);
		expect(await seriesCount(probe, runId)).toBe(100);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100);
		await gate.query("rollback");
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(WIDE_POINTS));
		expect(await seriesCount(probe, runId)).toBe(WIDE);
		expect(await segmentRows(probe, runId)).toBe(WIDE);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(WIDE_POINTS);
	});

	it("大量指标点：写入中途保留期清理照常生效", async () => {
		const { runId, task } = await start();
		const db = openPurgeDb();
		const probe = await connectDb();
		const gate = await connectDb();
		await holdAtRow(gate, 150, "hold");
		await gate.query("begin");
		await gate.query("select pg_advisory_xact_lock(7050)");
		agent.metrics(task, wide(WIDE, PER));
		await agent.sync();
		dueForWrite();
		await eventually(async () =>
			expect(await waitingOn(probe, "metric_segments")).toBeGreaterThan(0),
		);
		expect(await seriesCount(probe, runId)).toBe(100);
		let purged = false;
		const purging = db
			.transaction((tx) => purgeRunMetrics(tx, [runId], clock().now()))
			.then(() => {
				purged = true;
			});
		await eventually(async () => expect(await waitingOn(probe, "pg_advisory")).toBeGreaterThan(0));
		expect(purged).toBe(false);
		await gate.query("rollback");
		await purging;
		await eventually(async () =>
			expect(await summary(runId)).toEqual({ run_id: runId, expired: true, tasks: [] }),
		);
		await agent.sync();
		expect(await seriesCount(probe, runId)).toBe(0);
		expect(await segmentRows(probe, runId)).toBe(200);
		agent.metrics(task, longSeries("tps", 5));
		await agent.sync();
		expect(await segmentRows(probe, runId)).toBe(200);
		expect(await seriesCount(probe, runId)).toBe(0);
	});

	it("大量指标点：写入失败后重试，点数不重复", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await logSegments(probe);
		const gate = await connectDb();
		await holdAtRow(gate, 150, "fail");
		agent.metrics(task, wide(WIDE, PER));
		// 任务结束时写入失败：已经写完的部分留在库里，其余的点还在内存里，等下一次周期写入。
		await agent.succeed(task);
		await eventually(async () => expect(await segmentRows(probe, runId)).toBe(100));
		expect(await seriesCount(probe, runId)).toBe(100);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100);
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(WIDE_POINTS));
		expect(await segmentRows(probe, runId)).toBe(WIDE);
		const log = (await probe.query("select start_at, metric, labels, op from seg_log")).rows;
		expect(log).toHaveLength(WIDE);
		expect(new Set(log.map((r) => `${r.metric}${r.labels}${r.start_at.toISOString()}`)).size).toBe(
			WIDE,
		);
		expect(await taskPoints(probe, task.taskId)).toBe(WIDE_POINTS);
		expect(await summedPoints(probe, runId)).toBe(WIDE_POINTS);
	});

	const failAfter = async (db: pg.Client, n: number) => {
		await db.query("create sequence if not exists fail_attempts");
		await db.query("select setval('fail_attempts', 1, false)");
		await db.query(`create function fail_seg() returns trigger language plpgsql as $$
			begin
				if (select count(*) from metric_segments where run_id = NEW.run_id) >= ${n} then
					perform nextval('fail_attempts');
					raise exception 'injected';
				end if;
				return NEW;
			end $$`);
		await db.query(
			"create trigger fail_seg before insert on metric_segments for each row execute function fail_seg()",
		);
	};
	const dropFail = (db: pg.Client) => db.query("drop function fail_seg() cascade");
	const failures = (db: pg.Client) =>
		scalar(db, "select case when is_called then last_value else 0 end as n from fail_attempts");
	const restart = async (task: { taskId: string; attempt: number }) => {
		await agent.disconnect();
		await cp.restart();
		agent = await FakeAgent.connect(
			cp.grpcUrl,
			{
				name: "agent-a",
				runningTasks: [{ taskId: task.taskId, attempt: task.attempt, started: true }],
			},
			{ clock: cp.clock },
		);
	};
	const seriesPoints = async (db: pg.Client, runId: string, metric: string) =>
		scalar(
			db,
			"select coalesce(sum(points), 0)::int as n from metric_series where run_id = $1 and metric = $2",
			[runId, metric],
		);

	it("大量指标点：单个序列在几批写入失败后，攒下的段一次写完", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await logSegments(probe);
		await failAfter(probe, 0);
		agent.metrics(task, longSeries("tps", 150 * SEG));
		await agent.sync();
		await eventually(async () => expect(await failures(probe)).toBe(2));
		expect(await segmentRows(probe, runId)).toBe(0);
		expect(await taskPoints(probe, task.taskId)).toBe(0);
		await dropFail(probe);
		agent.metrics(task, longSeries("tps", 100 * SEG + 50, {}, 150 * SEG));
		await agent.sync();
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(250 * SEG + 50));
		const counts = await perTx(probe);
		expect(Math.max(...counts)).toBeLessThanOrEqual(100);
		expect(counts.filter((n) => n === 100).length).toBeGreaterThanOrEqual(2);
		expect(await segmentRows(probe, runId)).toBe(251);
		expect(await seriesCount(probe, runId)).toBe(1);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(250 * SEG + 50);
		expect(await seriesPoints(probe, runId, "tps")).toBe(250 * SEG + 50);
	});

	it("大量指标点：控制面重启后继续写完", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await logSegments(probe);
		await failAfter(probe, 100);
		agent.metrics(task, wide(150, PER));
		await agent.sync();
		dueForWrite();
		await eventually(async () => expect(await segmentRows(probe, runId)).toBe(100));
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100);

		await restart(task);
		await dropFail(probe);
		const before = await segmentRows(probe, runId);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100);
		agent.metrics(task, wide(150, 7, 0, 100));
		await agent.succeed(task);
		await eventually(async () =>
			expect(await taskPoints(probe, task.taskId)).toBe(FIRST_100 + 150 * 7),
		);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100 + 150 * 7);
		expect(await labelPoints(probe, runId, "h0")).toBe(PER + 7);
		expect(await labelPoints(probe, runId, "h120")).toBe(7);
		expect(await segmentRows(probe, runId)).toBe(before + 150);
		expect(await scalar(probe, "select count(*)::int as n from seg_log where op = 'UPDATE'")).toBe(
			0,
		);
	});

	it("大量指标点：重复重启后点数一致", async () => {
		await agent.disconnect();
		await cp.close();
		await boot({ metricLimitBytes: 28 * 30_000 });
		const { runId, task } = await start();
		const probe = await connectDb();
		for (const stored of [10_000, 20_000, 30_000]) {
			const base = await segmentRows(probe, runId);
			await failAfter(probe, base + 100);
			agent.metrics(task, wide(150, 100, stored));
			await agent.sync();
			dueForWrite();
			await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(stored));
			expect(await consistentPoints(probe, runId, task.taskId)).toBe(stored);
			await restart(task);
			await dropFail(probe);
			expect(await consistentPoints(probe, runId, task.taskId)).toBe(stored);
		}
		agent.metrics(task, wide(5, 100, 9_000_000));
		await agent.succeed(task);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(30_000);
		const res = await cp.fetch(`/runs/${runId}/metrics/summary`);
		expect(metricsApi.summary.response.parse(await res.json()).tasks[0]).toMatchObject({
			truncated: true,
		});
	});

	it("大量指标点：连续失败后点数一致", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		await failAfter(probe, 100);
		agent.metrics(task, wide(150, PER));
		await agent.sync();
		dueForWrite();
		await eventually(async () => expect(await failures(probe)).toBe(3));
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100);
		await dropFail(probe);
		agent.metrics(task, wide(150, 7, 0, 100));
		await agent.succeed(task);
		await eventually(async () =>
			expect(await taskPoints(probe, task.taskId)).toBe(FIRST_100 + 150 * 7),
		);
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(FIRST_100 + 150 * 7);
		expect(await labelPoints(probe, runId, "h0")).toBe(PER + 7);
		expect(await labelPoints(probe, runId, "h120")).toBe(7);
	});

	it("大量指标点：写到一半再继续，点数不重复", async () => {
		const { runId, task } = await start();
		const probe = await connectDb();
		agent.metrics(task, wide(60, 50));
		await agent.sync();
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(60 * 50));
		const before = await segmentRows(probe, runId);
		await failAfter(probe, before + 50);
		agent.metrics(task, wide(60, 100, 0, 50));
		await eventually(async () => expect(await failures(probe)).toBe(1));
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(50 * 150 + 10 * 50);
		await dropFail(probe);
		dueForWrite();
		await eventually(async () => expect(await taskPoints(probe, task.taskId)).toBe(60 * 150));
		expect(await consistentPoints(probe, runId, task.taskId)).toBe(60 * 150);
		expect(await seriesCount(probe, runId)).toBe(60);
		expect(await segmentRows(probe, runId)).toBe(120);
	});

	const openPurgeDb = () => {
		const database = openDatabase(cp.database.url, () => {});
		closers.push(() => database.close());
		return database.db;
	};

	it("保留期清理先于写入：写入不留任何数据，摘要接口返回已过保留期", async () => {
		const { runId, task } = await start();
		agent.metrics(task, [["tps", at(1), 10]]);
		const db = openPurgeDb();
		const probe = await connectDb();
		let commit: () => void = () => {};
		const hold = new Promise<void>((resolve) => {
			commit = resolve;
		});
		let marked: () => void = () => {};
		const purgeMarked = new Promise<void>((resolve) => {
			marked = resolve;
		});
		const purging = db.transaction(async (tx) => {
			await purgeRunMetrics(tx, [runId], clock().now());
			marked();
			await hold;
		});
		await purgeMarked;

		clock().advance(11_000);
		await eventually(async () => expect(await waitingOn(probe, "pg_advisory")).toBeGreaterThan(0));
		expect(await seriesCount(probe, runId)).toBe(0);

		commit();
		await purging;
		await eventually(async () =>
			expect(await summary(runId)).toEqual({ run_id: runId, expired: true, tasks: [] }),
		);
		await agent.sync();
		expect(await seriesCount(probe, runId)).toBe(0);
	});

	it("写入先于保留期清理：清理在写完后生效，摘要被删", async () => {
		const { runId, task } = await start();
		agent.metrics(task, [["tps", at(1), 10]]);
		const db = openPurgeDb();
		const probe = await connectDb();
		const release = await lockSeriesTable();
		clock().advance(11_000);
		await eventually(async () =>
			expect(await waitingOn(probe, "metric_series")).toBeGreaterThan(0),
		);

		let purged = false;
		const purging = db
			.transaction((tx) => purgeRunMetrics(tx, [runId], clock().now()))
			.then(() => {
				purged = true;
			});
		await eventually(async () => expect(await waitingOn(probe, "pg_advisory")).toBeGreaterThan(0));
		expect(purged).toBe(false);

		await release();
		await purging;
		expect(await seriesCount(probe, runId)).toBe(0);
		expect(await summary(runId)).toEqual({ run_id: runId, expired: true, tasks: [] });
	});
});
