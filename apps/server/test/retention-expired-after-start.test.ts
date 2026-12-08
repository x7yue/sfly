// 保留期清理开始处理一个运行之后，它的日志、产物和动作都显示已过期：读到的只有「已过期」，没有旧内容，也不会等；
// 清理没有做完时也一样。清理开始之后，系统写的日志行和 Agent 迟到的日志都不再写回已清理的目录。走真实的文件、HTTP、SSE 和数据库。
import { rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { logsApi } from "@sfly/schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "../src/artifacts/artifact-store.js";
import { openDatabase } from "../src/db/database.js";
import { TaskLogs } from "../src/logs/task-logs.js";
import { Retention } from "../src/retention/retention.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent, type TaskRef } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { writeRecordedLogs } from "./support/recorded-logs.js";
import { SseClient } from "./support/sse-client.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
/** 日志里的旧内容（`writeRecordedLogs` 写的行）：已过期之后的任何响应里都不该出现。 */
const OLD_TEXT = "第 1 行";

describe("保留期清理开始之后，日志、产物和动作显示已过期", () => {
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let api: InstanceType<typeof ApiClient>;
	let database: ReturnType<typeof openDatabase>;
	let scenario: string;

	beforeAll(async () => {
		// 控制面自己的清理这里不会处理这些运行：开始清理由用例自己模拟。
		cp = await startTestControlPlane({ artifactLimitBytes: 1000, retentionDays: 36_500 });
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", slots: 16 },
			{ clock: cp.clock },
		);
		api = new ApiClient(cp);
		scenario = await api.orchestrationWith(DOC);
		database = openDatabase(cp.database.url, () => {});
	}, 90_000);
	afterAll(async () => {
		await database?.close();
		await agent?.disconnect();
		await cp?.close();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const sql = (text: string, args: unknown[] = []) => database.pool.query(text, args);
	const text = async (path: string) => (await cp.fetch(path)).text();
	const json = async <T>(path: string) => (await cp.fetch(path)).json() as Promise<T>;
	const settledWithin = async (promise: Promise<unknown>, ms: number) => {
		let done = false;
		void promise.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, ms));
		return done;
	};

	/** 一个有日志、一个动作、一项产物的运行，任务已经失败、运行已经结束。 */
	const endedRun = async () => {
		const runId = await api.triggerOk(scenario);
		const task = await agent.nextAssign();
		await writeRecordedLogs(cp, agent, task, 2);
		const now = cp.clock.now().getTime();
		agent.actions(task, [
			agent.actionStart(1, "call", now + 1_000),
			agent.actionEnd(1, "failed", now + 2_000, { reason: "no" }),
		]);
		await eventually(async () => {
			expect(
				(await json<{ actions: unknown[] }>(`/tasks/${task.taskId}/actions`)).actions,
			).toHaveLength(1);
		});
		const body = new PassThrough();
		body.end(Buffer.alloc(10, 1));
		const saved = await new ArtifactStore({
			db: database.db,
			clock: cp.clock,
			dataDir: cp.dataDir,
			limitBytes: 1000,
		}).save(task.taskId, "out.bin", body);
		expect(saved.ok).toBe(true);
		await agent.fail(task, "boom", ErrorKind.NODE_ERROR);
		await eventually(async () => expect((await api.run(runId)).ended_at).not.toBeNull());
		return { runId, task, taskId: task.taskId, dir: join(cp.dataDir, "logs", runId) };
	};
	const startMarker = (runId: string) =>
		sql("update runs set purge_started_at = now() where id = $1", [runId]);
	/** 连着的流连上之后收到的带内容的事件（不算周期性的 `time`，也不算没有内容的 `logs`）。 */
	const eventsOf = async (stream: SseClient) => {
		await new Promise((resolve) => setTimeout(resolve, 300));
		return stream.received.filter(
			(e) =>
				e.event !== "time" &&
				!(e.event === "logs" && (e.data as { lines: unknown[] }).lines.length === 0),
		);
	};

	it("清理开始、目录和记录还在：任务日志页、两种流、两种下载、运行摘要、产物清单和动作都只显示已过期，没有旧内容", async () => {
		const { runId, taskId } = await endedRun();
		// 开始之前：这些都读得到内容，也读得到流的回放。
		const live = (await json<{ live_after: string }>(`/runs/${runId}/logs`)).live_after;
		expect((await json<{ lines: unknown[] }>(`/tasks/${taskId}/logs`)).lines).toHaveLength(2);
		expect(
			(await json<{ artifacts: unknown[] }>(`/tasks/${taskId}/artifacts`)).artifacts,
		).toHaveLength(1);
		const control = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
		await control.next("logs");
		control.close();

		await startMarker(runId);
		const waiting = vi.spyOn(Retention.prototype, "isPurgedAfterWait");
		// 另一个连接持着运行的行：读的一方不该去等它。
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for update", [runId]);
		try {
			const taskPage = logsApi.page.response.parse(await json(`/tasks/${taskId}/logs`));
			expect(taskPage).toMatchObject({
				expired: true,
				lines: [],
				locate: null,
				file_problem: null,
			});
			const located = logsApi.page.response.parse(
				await json(`/tasks/${taskId}/logs?at=${encodeURIComponent(new Date().toISOString())}`),
			);
			expect(located).toMatchObject({ expired: true, lines: [], locate: null });
			const runPage = logsApi.runPage.response.parse(await json(`/runs/${runId}/logs`));
			expect(runPage).toMatchObject({ expired: true, lines: [] });
			for (const path of [`/tasks/${taskId}/logs/download`, `/runs/${runId}/logs/download`]) {
				const res = await cp.fetch(path);
				expect(res.status).toBe(410);
				expect(await res.text()).not.toContain(OLD_TEXT);
			}
			const taskStream = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
			const runStream = await SseClient.open(
				cp,
				`/runs/${runId}/logs/events?after=${encodeURIComponent(live)}`,
			);
			expect(await eventsOf(taskStream)).toEqual([]);
			expect(await eventsOf(runStream)).toEqual([]);
			taskStream.close();
			runStream.close();

			const summary = await text(`/runs/${runId}/summary`);
			expect(summary).not.toContain(OLD_TEXT);
			const failed = (JSON.parse(summary) as { failed_tasks: { logs: unknown }[] }).failed_tasks;
			expect(failed[0]?.logs).toEqual({ lines: [], earlier: false, expired: true, missing: false });

			const artifacts = await json<{ expired: boolean; artifacts: unknown[] }>(
				`/tasks/${taskId}/artifacts`,
			);
			expect(artifacts).toMatchObject({ expired: true, artifacts: [] });
			expect((await cp.fetch(`/tasks/${taskId}/artifacts/out.bin`)).status).toBe(410);
			const actions = await json<{ expired: boolean; actions: unknown[] }>(
				`/tasks/${taskId}/actions`,
			);
			expect(actions).toMatchObject({ expired: true, actions: [] });
			expect(waiting).not.toHaveBeenCalled();
		} finally {
			await holder.query("rollback");
			await holder.end();
		}
	}, 60_000);

	it("清理开始、目录已经删掉：六个读日志的出口都马上显示已过期，不进入核对，不等", async () => {
		const { runId, taskId, dir } = await endedRun();
		const live = (await json<{ live_after: string }>(`/runs/${runId}/logs`)).live_after;
		await startMarker(runId);
		rmSync(dir, { recursive: true, force: true });
		const waiting = vi.spyOn(Retention.prototype, "isPurgedAfterWait");
		const holder = new pg.Client({ connectionString: cp.database.url });
		await holder.connect();
		await holder.query("begin");
		await holder.query("select id from runs where id = $1 for update", [runId]);
		try {
			const reads = [
				cp.fetch(`/tasks/${taskId}/logs`),
				cp.fetch(`/runs/${runId}/logs`),
				cp.fetch(`/tasks/${taskId}/logs/download`),
				cp.fetch(`/runs/${runId}/logs/download`),
			];
			const streams = [
				SseClient.open(cp, `/tasks/${taskId}/logs/events`),
				SseClient.open(cp, `/runs/${runId}/logs/events?after=${encodeURIComponent(live)}`),
			];
			expect(await settledWithin(Promise.all([...reads, ...streams]), 1_000)).toBe(true);
			const [taskPage, runPage, taskDownload, runDownload] = await Promise.all(reads);
			expect(await taskPage?.json()).toMatchObject({ expired: true, file_problem: null });
			expect(await runPage?.json()).toMatchObject({
				expired: true,
				file_problems: [],
				file_problems_total: 0,
			});
			expect(taskDownload?.status).toBe(410);
			expect(runDownload?.status).toBe(410);
			for (const stream of await Promise.all(streams)) {
				expect(await eventsOf(stream)).toEqual([]);
				stream.close();
			}
			expect(waiting).not.toHaveBeenCalled();
		} finally {
			await holder.query("rollback");
			await holder.end();
		}
	}, 60_000);

	describe("清理开始之后的写入", () => {
		const gone = (path: string) =>
			lstat(path).then(
				() => false,
				() => true,
			);
		const logCounts = async (taskId: string) =>
			(
				await sql(
					"select log_seq::int as log_seq, log_bytes::int as log_bytes from tasks where id = $1",
					[taskId],
				)
			).rows[0] as {
				log_seq: number;
				log_bytes: number;
			};
		const runningRun = async () => {
			const runId = await api.triggerOk(scenario);
			const task: TaskRef = await agent.nextAssign();
			await writeRecordedLogs(cp, agent, task, 2);
			return { runId, taskId: task.taskId, task, dir: join(cp.dataDir, "logs", runId) };
		};
		/** 测试自己的日志写入对象，用同一个数据库和数据目录。 */
		const ownLogs = () =>
			new TaskLogs({
				db: database.db,
				clock: cp.clock,
				dataDir: cp.dataDir,
				runSecrets: {
					shared: (_runId, work) => work(),
					admitted: async () => undefined,
					committedSet: async () => undefined,
					countDropped: async () => {},
				},
			});

		it.each([
			["开始清理", "purge_started_at"],
			["清理完成", "purged_at"],
		])(
			"%s之后：系统写的行和 Agent 迟到的日志都不再写，目录不会重新出现，日志计数不增长",
			async (_name, column) => {
				const { runId, taskId, task, dir } = await runningRun();
				const before = await logCounts(taskId);
				await sql(`update runs set ${column} = now() where id = $1`, [runId]);
				rmSync(dir, { recursive: true, force: true });

				await ownLogs().appendSystem(taskId, "warn", "迟到的系统行");
				agent.logs(task, [[3, "迟到的日志"]]);
				await agent.sync();

				expect(await gone(dir)).toBe(true);
				expect(await logCounts(taskId)).toEqual(before);
			},
			60_000,
		);

		it("只删过加密副本、没有开始清理的运行：系统写的行照常写入", async () => {
			const { taskId } = await runningRun();
			const before = await logCounts(taskId);
			await ownLogs().appendSystem(taskId, "warn", "系统行");
			expect((await logCounts(taskId)).log_seq).toBe(before.log_seq + 1);
		}, 60_000);
	});
});
