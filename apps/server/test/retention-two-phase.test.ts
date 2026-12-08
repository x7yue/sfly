// 保留期清理删目录期间，别的请求（取消运行、上传产物、读日志）立即得到结果；
// 目录没删完就出错，下一轮扫描接着做完；清理暂时处理不了一个运行时，只推迟这一个。
// 用把 `rm` 换成会停住（或会失败）的钩子做出确定的次序，走真实的 HTTP 和真实的数据库。
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** 会停住的钩子：删 `path` 时调 `reached`，等 `release` 才继续（`release` 失败时这次删除失败）。 */
const hooks = vi.hoisted(() => ({
	rm: undefined as { path: string; reached: () => void; release: Promise<void> } | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const rm = async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
		const hook = hooks.rm;
		if (hook && String(path) === hook.path) {
			hooks.rm = undefined;
			hook.reached();
			await hook.release;
		}
		return actual.rm(path, options);
	};
	return { ...actual, default: { ...actual, rm }, rm };
});

const { ArtifactStore } = await import("../src/artifacts/artifact-store.js");
const { openDatabase } = await import("../src/db/database.js");
const { Retention } = await import("../src/retention/retention.js");
const { ApiClient } = await import("./support/api-client.js");
const { FakeAgent } = await import("./support/fake-agent.js");
const { publishPackage } = await import("./support/package-archive.js");
const { writeRecordedLogs } = await import("./support/recorded-logs.js");
const { startTestControlPlane } = await import("./support/test-control-plane.js");

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (path: string) =>
	lstat(path).then(
		() => true,
		() => false,
	);
const latch = () => {
	let open: () => void = () => {};
	let fail: (error: Error) => void = () => {};
	const opened = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	return { opened, open, fail };
};
/** 这段时间里有没有完成：没有完成说明它在等。 */
const settled = <T>(promise: Promise<T>, ms = 1_000) =>
	Promise.race([promise.then(() => "done" as const), sleep(ms).then(() => "pending" as const)]);

describe("保留期清理分步做", () => {
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let api: InstanceType<typeof ApiClient>;
	let database: ReturnType<typeof openDatabase>;
	let scenario: string;

	beforeAll(async () => {
		// 控制面自己的清理很久才扫一次（保留期 100 年）：这里的清理只由用例自己调。
		cp = await startTestControlPlane({ artifactLimitBytes: 1000, retentionDays: 36_500 });
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		api = new ApiClient(cp);
		scenario = await api.orchestrationWith(DOC);
		database = openDatabase(cp.database.url, () => {});
	}, 90_000);
	afterAll(async () => {
		hooks.rm = undefined;
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});
	afterEach(() => {
		hooks.rm = undefined;
		vi.restoreAllMocks();
	});

	/** 一个有日志的运行，结束时间已经改到很久以前（清理会处理它）。 */
	const dueRun = async () => {
		const runId = await api.triggerOk(scenario);
		const task = await agent.nextAssign();
		await writeRecordedLogs(cp, agent, task, 3);
		await database.pool.query("update runs set ended_at = '2000-01-01' where id = $1", [runId]);
		return { runId, task, taskId: task.taskId };
	};
	const retention = (
		options: { purgeWaitMs?: number; onPostponed?: (runId: string) => void } = {},
	) =>
		new Retention({
			db: database.db,
			clock: cp.clock,
			dataDir: cp.dataDir,
			deletingVault: (_runId, work) => work(),
			...options,
		});
	const markers = async (runId: string) =>
		(
			await database.pool.query("select purge_started_at, purged_at from runs where id = $1", [
				runId,
			])
		).rows[0] as { purge_started_at: Date | null; purged_at: Date | null };
	const idleInTransaction = async () =>
		(
			await database.pool.query(
				`select count(*)::int as n from pg_stat_activity
				where datname = current_database() and state = 'idle in transaction'`,
			)
		).rows[0].n as number;

	it("删目录期间：取消、上传产物、读日志都立即得到结果，不进入等待；删完之后记录都清掉", async () => {
		const { runId, taskId } = await dueRun();
		const waiting = vi.spyOn(Retention.prototype, "isPurgedAfterWait");
		const reached = latch();
		const release = latch();
		hooks.rm = {
			path: join(cp.dataDir, "artifacts", runId),
			reached: reached.open,
			release: release.opened,
		};
		const sweeping = retention().sweep();
		await reached.opened; // 删目录停住了，清理还没有结束
		try {
			expect(await markers(runId)).toMatchObject({ purged_at: null });
			expect((await markers(runId)).purge_started_at).not.toBeNull();
			expect(await idleInTransaction()).toBe(0);

			const body = new PassThrough();
			body.end(Buffer.alloc(10, 1));
			const saving = new ArtifactStore({
				db: database.db,
				clock: cp.clock,
				dataDir: cp.dataDir,
				limitBytes: 1000,
			}).save(taskId, "late.bin", body);
			expect(await settled(saving)).toBe("done");
			expect(await saving).toMatchObject({ ok: false, status: 409, code: "task_not_running" });

			const page = cp.fetch(`/runs/${runId}/logs`).then((r) => r.json());
			expect(await settled(page)).toBe("done");
			expect(await page).toMatchObject({ expired: true });
			expect(waiting).not.toHaveBeenCalled();

			const cancelling = api.cancel(runId);
			expect(await settled(cancelling)).toBe("done");
			await cancelling;
			expect(await idleInTransaction()).toBe(0);
		} finally {
			release.open();
		}
		expect(await sweeping).toBe(1);

		const done = await markers(runId);
		expect(done.purged_at).not.toBeNull();
		const left = await database.pool.query(
			"select count(*)::int as n from artifacts where run_id = $1",
			[runId],
		);
		expect(left.rows[0].n).toBe(0);
		expect(await exists(join(cp.dataDir, "logs", runId))).toBe(false);
		expect(await exists(join(cp.dataDir, "artifacts", runId))).toBe(false);
	}, 60_000);

	it("删目录时出错：已经写下的标记留着，读和上传仍按已清理处理；下一轮扫描接着做完", async () => {
		const { runId } = await dueRun();
		const reached = latch();
		const release = latch();
		hooks.rm = {
			path: join(cp.dataDir, "artifacts", runId),
			reached: reached.open,
			release: release.opened,
		};
		const failed = retention()
			.sweep()
			.then(
				() => "ok",
				(error: Error) => error.message,
			);
		await reached.opened;
		release.fail(new Error("删除没有成功"));
		expect(await failed).toBe("删除没有成功");

		const half = await markers(runId);
		expect(half.purge_started_at).not.toBeNull();
		expect(half.purged_at).toBeNull();
		expect(await retention().isPurged(runId)).toBe(true);

		expect(await retention().sweep()).toBe(1);
		const done = await markers(runId);
		expect(done.purged_at).not.toBeNull();
		expect(await exists(join(cp.dataDir, "logs", runId))).toBe(false);
	}, 60_000);

	it("清理暂时处理不了一个运行：只推迟这一个（记一行），其余照常做；之后的下一轮做完", async () => {
		const held = await dueRun();
		const other = await dueRun();
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for update", [held.runId]);
		const postponed: string[] = [];
		try {
			const started = Date.now();
			const handled = await retention({
				purgeWaitMs: 300,
				onPostponed: (runId) => postponed.push(runId),
			}).sweep();
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(postponed).toEqual([held.runId]);
			expect(handled).toBe(1);
			expect((await markers(held.runId)).purge_started_at).toBeNull();
			expect((await markers(other.runId)).purged_at).not.toBeNull();
		} finally {
			await holder.query("rollback");
			await holder.end();
		}
		expect(await retention().sweep()).toBe(1);
		expect((await markers(held.runId)).purged_at).not.toBeNull();
		expect(postponed).toHaveLength(1);
	}, 60_000);
});
