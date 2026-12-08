// 指标清理推迟或没有完成时，运行的指标摘要和过期状态保持原样，下一次清理可以完成；别处的指标写入照常完成。
// 清理用自己的时钟和实例，不是控制面自带的那一个。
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
const latch = () => {
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 一件本该有结果的事：卡住时失败。 */
const promptly = <T>(promise: Promise<T>, what: string, ms = 20_000): Promise<T> =>
	Promise.race([
		promise,
		sleep(ms).then(() => {
			throw new Error(`${what}没有及时得到结果`);
		}),
	]);
/** 错误和它的原因里的文字。 */
const reasonOf = (error: unknown): string =>
	error instanceof Error
		? `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`
		: String(error);
const OLD_PARTITION = "metric_segments_20260101";

/** 一个控制面、一个假 Agent 和自己的数据库连接；每组用例各用一套。 */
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

	/** 清理的实例：时钟在较晚的一天，更早那一天结束的运行都已过期。 */
	const retention = (now = "2026-02-15T00:00:00.000Z") =>
		new MetricRetention({
			db: env.database.db,
			clock: new ManualClock(now),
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

	/** 一个运行，上报一个指标点并成功结束，摘要写好了。 */
	const finishedRun = async () => {
		const api = new ApiClient(env.cp);
		const runId = await api.triggerOk(await api.orchestrationWith(DOC));
		const task = await env.agent.nextAssign();
		env.agent.metrics(task, [["tps", Math.floor(env.cp.clock.now().getTime() / 1000) + 1, 10]]);
		await env.agent.succeed(task);
		await eventually(async () => expect(await summaries(runId)).toBeGreaterThan(0));
		return runId;
	};
	/** 一个还在运行、已经上报了指标点的运行。 */
	const runningRun = async () => {
		const api = new ApiClient(env.cp);
		const runId = await api.triggerOk(await api.orchestrationWith(DOC));
		const task = await env.agent.nextAssign();
		env.agent.metrics(task, [["tps", Math.floor(env.cp.clock.now().getTime() / 1000) + 1, 10]]);
		return { runId, task };
	};
	/** 数据库里有几个连接在等待。 */
	const waitingOn = async (lock: "advisory" | "relation") =>
		(
			await env.database.pool.query(
				`select count(*)::int as n from pg_stat_activity
				where datname = current_database() and wait_event_type = 'Lock' and wait_event = $1`,
				[lock],
			)
		).rows[0].n as number;
	const deadlocks = async () =>
		(
			await env.database.pool.query(
				"select deadlocks::int as n from pg_stat_database where datname = current_database()",
			)
		).rows[0].n as number;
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
		runningRun,
		waitingOn,
		deadlocks,
		client,
	};
}

describe("指标清理推迟后下次完成", () => {
	const t = useEnvironment();

	it("指标清理推迟：这一次没有改动任何指标，同时结束的运行照常写入指标；下一次清理完成", async () => {
		const old = await t.finishedRun();
		const live = await t.runningRun();
		expect(await t.partitions()).toContain(OLD_PARTITION);
		const reader = await t.client();
		await reader.query("begin");
		await reader.query(`select count(*) from ${OLD_PARTITION}`);
		const before = t.postponed.length;
		let finishing: Promise<unknown> = Promise.resolve();
		try {
			const sweeping = t.retention().sweep();
			// 清理进行时，另一个运行结束。
			await eventually(async () => expect(await t.waitingOn("relation")).toBeGreaterThan(0));
			finishing = t.env.agent.succeed(live.task);
			await eventually(async () => expect(await t.waitingOn("advisory")).toBeGreaterThan(0));
			expect(await t.summaries(live.runId)).toBe(0);
			await promptly(sweeping, "指标清理"); // 这一次清理推迟，不会一直等下去
			expect(t.postponed.length).toBe(before + 1);

			expect(await t.partitions()).toContain(OLD_PARTITION);
			expect(await t.purgedAt(old)).toBeNull();
			expect(await t.summaries(old)).toBeGreaterThan(0);
			expect((await t.summaryView(old)).expired).toBe(false);
			await promptly(finishing, "指标写入");
			await eventually(async () => expect(await t.summaries(live.runId)).toBeGreaterThan(0));
		} finally {
			await reader.query("rollback");
			await reader.end();
			await finishing.catch(() => {});
		}

		await t.retention().sweep();
		expect(t.postponed.length).toBe(before + 1);
		expect(await t.partitions()).not.toContain(OLD_PARTITION);
		expect(await t.purgedAt(old)).not.toBeNull();
		expect(await t.summaries(old)).toBe(0);
		expect((await t.summaryView(old)).expired).toBe(true);
	}, 60_000);
});

describe("指标清理没有完成", () => {
	const t = useEnvironment();

	it("指标清理没有完成：指标摘要和过期状态保持原样；下一次清理完成", async () => {
		const runId = await t.finishedRun();
		const blocker = await t.client();
		// 做出清理没有完成的情况。
		await blocker.query(`create view old_partition_view as select * from ${OLD_PARTITION}`);
		const before = t.postponed.length;
		try {
			const failure = await t
				.retention()
				.sweep()
				.then(
					() => undefined,
					(error: unknown) => reasonOf(error),
				);
			expect(failure).toMatch(/depend/);
			expect(t.postponed.length).toBe(before); // 没有完成，不是推迟
			expect(await t.partitions()).toContain(OLD_PARTITION);
			expect(await t.purgedAt(runId)).toBeNull();
			expect(await t.summaries(runId)).toBeGreaterThan(0);
			expect((await t.summaryView(runId)).expired).toBe(false);
		} finally {
			await blocker.query("drop view if exists old_partition_view");
			await blocker.end();
		}

		await t.retention().sweep();
		expect(await t.partitions()).not.toContain(OLD_PARTITION);
		expect(await t.purgedAt(runId)).not.toBeNull();
		expect(await t.summaries(runId)).toBe(0);
		expect((await t.summaryView(runId)).expired).toBe(true);
	}, 60_000);
});

describe("运行结束时的指标写入与清理", () => {
	const t = useEnvironment();

	it("运行结束时指标还在写入：这一次清理推迟，下一次完成，写入不受影响", async () => {
		const runId = await t.finishedRun();
		// 清理的时钟定在运行已过保留期的那一天。
		const now = "2026-01-31T12:00:00.000Z";
		const writing = latch();
		const taken = latch();
		const writes = t.env.database.db.transaction(async (tx) => {
			await lockMetricWrite(tx, runId, false);
			taken.open();
			await writing.opened;
		});
		await promptly(taken.opened, "指标写入开始");
		const before = t.postponed.length;
		try {
			await promptly(t.retention(now).sweep(), "指标清理");
			expect(t.postponed.length).toBe(before + 1); // 这一次清理推迟
			expect(await t.purgedAt(runId)).toBeNull();
			expect(await t.summaries(runId)).toBeGreaterThan(0);
		} finally {
			writing.open();
		}
		await writes;
		await eventually(async () => expect(await t.waitingOn("advisory")).toBe(0));

		await t.retention(now).sweep();
		expect(t.postponed.length).toBe(before + 1);
		expect(await t.purgedAt(runId)).not.toBeNull();
		expect(await t.summaries(runId)).toBe(0);
		expect(await t.partitions()).toContain(OLD_PARTITION); // 旧数据还没到期
	}, 60_000);
});

describe("清理与运行同时推进", () => {
	const t = useEnvironment();

	it("一个运行正在推进、另一个同时更新：这一批清理推迟，双方都完成；下一次清理完成", async () => {
		const held = await t.finishedRun();
		const free = await t.finishedRun();
		const holder = await t.client();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for no key update", [held]);
		const before = t.postponed.length;
		const deadlocksBefore = await t.deadlocks();
		const endedBefore = (
			await t.env.database.pool.query("select ended_at from runs where id = $1", [free])
		).rows[0].ended_at as Date;
		try {
			// 清理和另一个运行的更新同时进行。
			const advancing = holder.query(
				"update runs set ended_at = ended_at + interval '1 second' where id = $1",
				[free],
			);
			const sweeping = t.retention().sweep();
			await promptly(Promise.all([advancing, sweeping]), "清理和运行的推进");
			await holder.query("commit");

			expect(t.postponed.length).toBe(before); // 这一批清理推迟
			expect(await t.partitions()).toContain(OLD_PARTITION);
			for (const runId of [held, free]) {
				expect(await t.purgedAt(runId)).toBeNull();
				expect(await t.summaries(runId)).toBeGreaterThan(0);
			}
			const endedAfter = (
				await t.env.database.pool.query("select ended_at from runs where id = $1", [free])
			).rows[0].ended_at as Date;
			expect(endedAfter.getTime()).toBe(endedBefore.getTime() + 1_000);
			await eventually(async () => expect(await t.deadlocks()).toBe(deadlocksBefore));
		} finally {
			await holder.query("rollback").catch(() => {});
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
