// 保留期清理进行期间，别的请求（取消运行、上传产物、读日志）立即得到结果，清理开始后日志和产物显示已过期；
// 清理出错或推迟的运行，下一次可以完成；一个运行暂时处理不了时，其他运行照常清理。
// 把删除目录换成会停住（或会失败）的钩子，让次序确定；走真实的 HTTP、数据库和控制面自己的清理。
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** 会停住的钩子：删 `path` 时调 `reached`，等 `release` 才继续（`release` 失败时这次删除失败）。 */
const hooks = vi.hoisted(() => ({
	rm: new Map<string, { reached: () => void; release: Promise<void> }>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const rm = async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
		const hook = hooks.rm.get(String(path));
		if (hook) {
			hooks.rm.delete(String(path));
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
const { eventually } = await import("./support/eventually.js");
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
/** 等一个本该马上有结果的请求：卡住时尽早失败（这个上限只用来判失败，不是通过的条件）。 */
const promptly = <T>(promise: Promise<T>, what: string, ms = 15_000): Promise<T> =>
	Promise.race([
		promise,
		sleep(ms).then(() => {
			throw new Error(`${what}没有及时得到结果`);
		}),
	]);
/** 这段时间里有没有完成：没有完成说明它在等（只用于「还没结束」这类否定的判断）。 */
const settled = <T>(promise: Promise<T>, ms = 300) =>
	Promise.race([promise.then(() => "done" as const), sleep(ms).then(() => "pending" as const)]);

describe("保留期清理进行期间", () => {
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let api: InstanceType<typeof ApiClient>;
	let database: ReturnType<typeof openDatabase>;
	let scenario: string;

	beforeAll(async () => {
		// 控制面自己的清理这里不会处理这些运行：清理只由用例自己调；要清理的运行把结束时间改到很久以前。
		cp = await startTestControlPlane({
			artifactLimitBytes: 1000,
			retentionDays: 36_500,
			purgeWaitMs: 300,
			retentionSweepIntervalMs: 86_400_000,
		});
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 16 });
		api = new ApiClient(cp);
		scenario = await api.orchestrationWith(DOC);
		database = openDatabase(cp.database.url, () => {});
	}, 90_000);
	afterAll(async () => {
		hooks.rm.clear();
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});
	afterEach(() => {
		hooks.rm.clear();
		vi.restoreAllMocks();
	});

	const store = () =>
		new ArtifactStore({
			db: database.db,
			clock: cp.clock,
			dataDir: cp.dataDir,
			limitBytes: 1000,
		});
	const upload = (taskId: string, name: string) => {
		const body = new PassThrough();
		body.end(Buffer.alloc(10, 1));
		return store().save(taskId, name, body);
	};
	const artifactCount = async (runId: string) =>
		(
			await database.pool.query("select count(*)::int as n from artifacts where run_id = $1", [
				runId,
			])
		).rows[0].n as number;
	const logSeq = async (taskId: string) =>
		(await database.pool.query("select log_seq::int as n from tasks where id = $1", [taskId]))
			.rows[0].n as number;

	/**
	 * 一个真正结束的运行（强制取消），有日志、一项已经存下的产物，结束时间改到很久以前（清理会处理它）。
	 * 取消了的任务仍然接收产物，所以产物先存下、再让任务上报取消。
	 */
	const dueRun = async () => {
		const runId = await api.triggerOk(scenario);
		const task = await agent.nextAssign();
		await writeRecordedLogs(cp, agent, task, 3);
		await api.cancelOk(runId);
		await agent.nextCancel();
		await api.cancelOk(runId);
		await agent.nextCancel();
		expect(await upload(task.taskId, "kept.bin")).toMatchObject({ ok: true });
		await agent.cancelled(task);
		await eventually(async () => expect((await api.run(runId)).status).toBe("cancelled"));
		expect(await artifactCount(runId)).toBe(1);
		await database.pool.query("update runs set ended_at = '1900-01-01' where id = $1", [runId]);
		return { runId, task, taskId: task.taskId };
	};
	const sweep = () => cp.current.retention.sweep();
	const markers = async (runId: string) =>
		(
			await database.pool.query("select purge_started_at, purged_at from runs where id = $1", [
				runId,
			])
		).rows[0] as { purge_started_at: Date | null; purged_at: Date | null };
	/** 清理有没有留着没结束的数据库操作。 */
	const purgeIdleInTransaction = async () =>
		(
			await database.pool.query(
				`select count(*)::int as n from pg_stat_activity
				where datname = current_database() and state = 'idle in transaction'
					and query ilike '%purge%'`,
			)
		).rows[0].n as number;
	/** 让删这个运行的某个目录时停住；返回「已经停在这里」和「放行」。 */
	const stallAt = (dir: "logs" | "artifacts", runId: string) => {
		const reached = latch();
		const release = latch();
		hooks.rm.set(join(cp.dataDir, dir, runId), {
			reached: reached.open,
			release: release.opened,
		});
		return { reached: reached.opened, release };
	};

	it("删目录期间：取消、上传产物、读日志立即得到结果，日志和产物已显示过期；放行之后记录和文件都清掉", async () => {
		const { runId, task, taskId } = await dueRun();
		const waiting = vi.spyOn(Retention.prototype, "isPurgedAfterWait");
		const stall = stallAt("artifacts", runId);
		const sweeping = sweep();
		await stall.reached; // 删产物目录停住了，清理还没有结束
		try {
			const half = await markers(runId);
			expect(half.purge_started_at).not.toBeNull();
			expect(half.purged_at).toBeNull();
			expect(await purgeIdleInTransaction()).toBe(0);

			const cancelled = await promptly(api.cancel(runId), "取消");
			expect(cancelled.status).toBe(409);
			expect(await cancelled.json()).toMatchObject({ error: { code: "run_not_running" } });

			// 取消了的任务本来接收产物：现在被拒绝，只是因为清理已经开始。
			const late = await promptly(upload(taskId, "late.bin"), "上传");
			expect(late).toMatchObject({ ok: false, status: 409, code: "task_not_running" });
			const listed = await promptly(
				cp.fetch(`/tasks/${taskId}/artifacts`).then((r) => r.json()),
				"产物清单",
			);
			expect(listed).toMatchObject({ expired: true, artifacts: [] });
			const page = await promptly(
				cp.fetch(`/runs/${runId}/logs`).then((r) => r.json()),
				"日志页",
			);
			expect(page).toMatchObject({ expired: true, lines: [] });
			expect(waiting).not.toHaveBeenCalled();

			// Agent 这时迟到的日志：清理做完之后才轮到它，那时不再写回。
			agent.logs(task, [[4, "迟到的日志"]]);
		} finally {
			stall.release.open();
		}
		expect(await sweeping).toBe(1);
		await agent.sync();

		expect((await markers(runId)).purged_at).not.toBeNull();
		expect(await artifactCount(runId)).toBe(0);
		expect(await exists(join(cp.dataDir, "logs", runId))).toBe(false);
		expect(await exists(join(cp.dataDir, "artifacts", runId))).toBe(false);
		expect(await logSeq(taskId)).toBe(3);
	}, 60_000);

	it("两个目录里一个删失败、另一个还没删完：这一次清理要等另一个结束才报出错误；下一次接着做完", async () => {
		const { runId } = await dueRun();
		const failing = stallAt("artifacts", runId);
		const slow = stallAt("logs", runId);
		const failed = sweep().then(
			() => "ok",
			(error: Error) => error.message,
		);
		await Promise.all([failing.reached, slow.reached]);
		failing.release.fail(new Error("删除没有成功"));
		expect(await settled(failed)).toBe("pending");
		expect(await exists(join(cp.dataDir, "logs", runId))).toBe(true);
		slow.release.open();
		expect(await failed).toBe("删除没有成功");

		const half = await markers(runId);
		expect(half.purge_started_at).not.toBeNull();
		expect(half.purged_at).toBeNull();
		expect(await cp.current.retention.sweep()).toBe(1);
		const done = await markers(runId);
		expect(done.purged_at).not.toBeNull();
		expect(done.purge_started_at).toEqual(half.purge_started_at);
		expect(await exists(join(cp.dataDir, "logs", runId))).toBe(false);
	}, 60_000);

	it("清理的最后一步暂时做不了：这个运行推迟，其他运行照常清理；下一次接着做完", async () => {
		const held = await dueRun();
		const other = await dueRun();
		const stall = stallAt("artifacts", held.runId);
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		const sweeping = sweep();
		await stall.reached; // 这个运行已经开始清理、目录还没删完：这时占住它
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for update", [held.runId]);
		let started: Date | null = null;
		try {
			started = (await markers(held.runId)).purge_started_at;
			expect(started).not.toBeNull();
			stall.release.open();
			expect(await sweeping).toBe(1);
			expect((await markers(held.runId)).purged_at).toBeNull();
			expect((await markers(other.runId)).purged_at).not.toBeNull();
		} finally {
			await holder.query("rollback");
			await holder.end();
		}
		expect(await sweep()).toBe(1);
		const done = await markers(held.runId);
		expect(done.purged_at).not.toBeNull();
		expect(done.purge_started_at).toEqual(started);
	}, 60_000);

	it("清理一开始就处理不了一个运行：只推迟这一个（记一行），其余照常做；下一次做完", async () => {
		const held = await dueRun();
		const other = await dueRun();
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for update", [held.runId]);
		const postponed: string[] = [];
		const retention = (onPostponed?: (runId: string) => void) =>
			new Retention({
				db: database.db,
				clock: cp.clock,
				dataDir: cp.dataDir,
				retentionDays: 36_500,
				purgeWaitMs: 300,
				deletingVault: (_runId, work) => work(),
				...(onPostponed && { onPostponed }),
			});
		try {
			const handled = await retention((runId) => postponed.push(runId)).sweep();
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
