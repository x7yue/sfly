// 保留期清理处理一个运行之后，它的日志、产物和动作都显示已过期：读到的只有「已过期」，没有旧内容；
// 清理没有做完时也一样。清理之后，系统写的日志行和 Agent 发来的日志都不再写回已清理的目录。走真实的文件、HTTP、SSE 和数据库。
import { once } from "node:events";
import { appendFileSync, type ReadStream, readFileSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { logsApi } from "@sfly/schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TelemetryAcks } from "../src/agents/telemetry-ack.js";
import { ArtifactStore } from "../src/artifacts/artifact-store.js";
import { openDatabase } from "../src/db/database.js";
import { TaskLogs } from "../src/logs/task-logs.js";
import { Retention } from "../src/retention/retention.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent, type TaskRef } from "./support/fake-agent.js";
import { businessEvents, observeRunLogQueue, tapSubscriptions } from "./support/live-log-taps.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { writeRecordedLogs } from "./support/recorded-logs.js";
import { SseClient } from "./support/sse-client.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

/** 服务端打开过的文件读取流。 */
const opened = vi.hoisted(() => ({ streams: [] as ReadStream[] }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const createReadStream = (...args: Parameters<typeof actual.createReadStream>) => {
		const stream = actual.createReadStream(...args);
		opened.streams.push(stream);
		return stream;
	};
	return { ...actual, default: { ...actual, createReadStream }, createReadStream };
});

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
/** 日志里的旧内容（`writeRecordedLogs` 写的行）：已过期的响应里都不该出现。 */
const OLD_TEXT = "第 1 行";
/** 失败动作里的占位内容：已过期的运行摘要里不该出现。 */
const ACTION_TEXT = "占位的失败原因";

describe("保留期清理开始后日志、产物和动作显示已过期", () => {
	const clock = new ManualClock();
	let cp: Awaited<ReturnType<typeof startTestControlPlane>>;
	let agent: Awaited<ReturnType<typeof FakeAgent.connect>>;
	let api: InstanceType<typeof ApiClient>;
	let database: ReturnType<typeof openDatabase>;
	let scenario: string;

	beforeAll(async () => {
		// 清理只由用例自己触发。
		cp = await startTestControlPlane({
			clock,
			artifactLimitBytes: 1000,
			retentionDays: 36_500,
			sseHeartbeatMs: 20,
		});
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

	/** 一个有日志、一个失败动作、一项产物的运行，任务已经失败、运行已经结束。 */
	const endedRun = async (logLines = 2) => {
		const runId = await api.triggerOk(scenario);
		const task = await agent.nextAssign();
		await writeRecordedLogs(cp, agent, task, logLines);
		const now = cp.clock.now().getTime();
		agent.actions(task, [
			agent.actionStart(1, "call", now + 1_000),
			agent.actionEnd(1, "failed", now + 2_000, { reason: ACTION_TEXT }),
		]);
		await eventually(async () => {
			expect(
				(await json<{ actions: unknown[] }>(`/tasks/${task.taskId}/actions`)).actions,
			).toHaveLength(1);
		});
		const endedAt = now + 2_000;
		agent.actionSummary(task, {
			total: 1,
			reported: 1,
			recent_failed: [
				{
					id: 1,
					parent: null,
					depth: 0,
					name: "call",
					fields: {},
					...agent.stamp(now + 1_000),
					end_ts: endedAt,
					end_mono: agent.stamp(endedAt).mono,
					result: "failed",
					reason: ACTION_TEXT,
				},
			],
		});
		await eventually(async () => {
			expect((await json<{ total: number }>(`/tasks/${task.taskId}/actions/summary`)).total).toBe(
				1,
			);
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
	const startPurge = (runId: string) =>
		sql("update runs set purge_started_at = now() where id = $1", [runId]);
	const laterBatch = async (taskId: string) => {
		const page = await json<{ lines: Array<{ seq: number }> }>(`/tasks/${taskId}/logs`);
		return {
			task_id: taskId,
			lines: page.lines.map((l) => ({ ...l, seq: l.seq + 100_000, level: "error" })),
			offset: 0,
		};
	};

	it("任务日志页、日志流、日志下载、运行摘要、产物清单和动作都只显示已过期，没有旧内容", async () => {
		const { runId, taskId } = await endedRun();
		// 清理之前：这些都读得到内容，也读得到流的回放。
		expect((await json<{ lines: unknown[] }>(`/tasks/${taskId}/logs`)).lines).toHaveLength(2);
		const before = await json<{ failed_actions: unknown[] }>(`/runs/${runId}/summary`);
		expect(JSON.stringify(before.failed_actions)).toContain(ACTION_TEXT);
		expect(
			(await json<{ artifacts: unknown[] }>(`/tasks/${taskId}/artifacts`)).artifacts,
		).toHaveLength(1);
		const control = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
		await control.next("logs");
		control.close();
		const later = await laterBatch(taskId);

		await startPurge(runId);
		const waiting = vi.spyOn(Retention.prototype, "isPurgedAfterWait");
		// 另一个连接在处理这个运行：读的一方不等它。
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
			const taps = tapSubscriptions();
			const taskStream = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
			const runStream = await SseClient.open(cp, `/runs/${runId}/logs/events`);
			// 日志流：任务日志流只收到一个没有内容的 logs 事件，运行日志流什么都没有收到；之后写入的行也不推送。
			await taskStream.next("logs");
			expect([taps.has(taskId), taps.has(runId)]).toEqual([false, false]);
			taps.publish(taskId, later);
			taps.publish(runId, later);
			expect(await businessEvents(taskStream, clock)).toMatchObject([
				{ event: "logs", data: { lines: [] } },
			]);
			expect(await businessEvents(runStream, clock)).toEqual([]);
			taskStream.close();
			runStream.close();

			const summary = await text(`/runs/${runId}/summary`);
			expect(summary).not.toContain(OLD_TEXT);
			expect(summary).not.toContain(ACTION_TEXT);
			const report = JSON.parse(summary) as {
				failed_tasks: { logs: unknown }[];
				failed_actions: unknown[];
			};
			expect(report.failed_tasks[0]?.logs).toEqual({
				lines: [],
				earlier: false,
				expired: true,
				missing: false,
			});
			expect(report.failed_actions).toEqual([]);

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

	it("日志目录已经不在：读日志的各处都马上显示已过期", async () => {
		const { runId, taskId, dir } = await endedRun();
		const later = await laterBatch(taskId);
		await startPurge(runId);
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
			const [taskPage, runPage, taskDownload, runDownload] = await Promise.all(reads);
			const taps = tapSubscriptions();
			const taskStream = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
			const runStream = await SseClient.open(cp, `/runs/${runId}/logs/events`);
			expect(await taskPage?.json()).toMatchObject({ expired: true, file_problem: null });
			expect(await runPage?.json()).toMatchObject({
				expired: true,
				file_problems: [],
				file_problems_total: 0,
			});
			expect(taskDownload?.status).toBe(410);
			expect(runDownload?.status).toBe(410);
			await taskStream.next("logs");
			expect([taps.has(taskId), taps.has(runId)]).toEqual([false, false]);
			taps.publish(taskId, later);
			taps.publish(runId, later);
			expect(await businessEvents(taskStream, clock)).toMatchObject([
				{ event: "logs", data: { lines: [] } },
			]);
			expect(await businessEvents(runStream, clock)).toEqual([]);
			taskStream.close();
			runStream.close();
			expect(waiting).not.toHaveBeenCalled();
		} finally {
			await holder.query("rollback");
			await holder.end();
		}
	}, 60_000);

	describe("请求处理期间运行被清理", () => {
		const purgedWhileReading = (runId: string, commitBefore: number) => {
			const actual = Retention.prototype.isPurged;
			let calls = 0;
			let done: () => void = () => {};
			const rechecked = new Promise<void>((resolve, reject) => {
				done = resolve;
				setTimeout(() => reject(new Error("请求没有处理到最后一步")), 10_000).unref();
			});
			vi.spyOn(Retention.prototype, "isPurged").mockImplementation(async function (
				this: Retention,
				id: string,
			) {
				if (id !== runId) return actual.call(this, id);
				calls += 1;
				if (calls === commitBefore) await startPurge(runId);
				const result = await actual.call(this, id);
				if (calls === commitBefore) done();
				return result;
			});
			return rechecked;
		};

		it("任务日志流：请求处理期间运行被清理，只收到一个没有内容的 logs 事件，之后写入的行也不推送", async () => {
			const { runId, taskId } = await endedRun();
			const later = await laterBatch(taskId);
			const taps = tapSubscriptions();
			const rechecked = purgedWhileReading(runId, 2);
			const stream = await SseClient.open(cp, `/tasks/${taskId}/logs/events`);
			await rechecked;
			await stream.next("logs");
			expect(taps.has(taskId)).toBe(false);
			taps.publish(taskId, later);
			const events = await businessEvents(stream, clock);
			stream.close();
			expect(events).toMatchObject([{ event: "logs", data: { lines: [] } }]);
			expect(JSON.stringify(events)).not.toContain(OLD_TEXT);
		}, 60_000);

		it.each([
			["有行可补发", 2, async () => ""],
			["要补发的行太多", 5_001, async () => ""],
			["筛选后没有可发的行", 2, async () => "level=error"],
			[
				"已经追平",
				2,
				async (runId: string) => {
					const control = await SseClient.open(cp, `/runs/${runId}/logs/events`);
					const { id } = await control.next("logs");
					control.close();
					return `after=${encodeURIComponent(id ?? "")}`;
				},
			],
		])(
			"运行日志流：请求处理期间运行被清理，%s也没有任何事件，之后写入的行也不推送",
			async (_name, logLines, queryOf) => {
				const { runId, taskId } = await endedRun(logLines);
				const query = await queryOf(runId);
				const later = await laterBatch(taskId);
				const taps = tapSubscriptions();
				const queueDone = observeRunLogQueue();
				const rechecked = purgedWhileReading(runId, 2);
				const stream = await SseClient.open(cp, `/runs/${runId}/logs/events?${query}`);
				await rechecked;
				await queueDone(1);
				taps.publish(runId, later);
				await queueDone(2);
				const events = await businessEvents(stream, clock);
				stream.close();
				expect(events).toEqual([]);
			},
			120_000,
		);

		it.each([2, 40])("日志行数不同的运行都能收到日志事件", async (logLines) => {
			const { runId } = await endedRun(logLines);
			const actual = Retention.prototype.isPurged;
			let calls = 0;
			vi.spyOn(Retention.prototype, "isPurged").mockImplementation(async function (
				this: Retention,
				id: string,
			) {
				if (id === runId) calls += 1;
				return actual.call(this, id);
			});
			const queueDone = observeRunLogQueue();
			const stream = await SseClient.open(cp, `/runs/${runId}/logs/events`);
			await stream.next("logs");
			await queueDone(1);
			stream.close();
			expect(calls).toBe(2);
		}, 60_000);

		it("运行摘要：请求处理期间运行被清理，整份摘要按已过期回答", async () => {
			const { runId } = await endedRun();
			const rechecked = purgedWhileReading(runId, 1);
			const summary = await text(`/runs/${runId}/summary`);
			await rechecked;
			expect(summary).not.toContain(OLD_TEXT);
			expect(summary).not.toContain(ACTION_TEXT);
			const report = JSON.parse(summary) as {
				failed_tasks: { logs: unknown }[];
				failed_actions: unknown[];
			};
			expect(report.failed_tasks[0]?.logs).toEqual({
				lines: [],
				earlier: false,
				expired: true,
				missing: false,
			});
			expect(report.failed_actions).toEqual([]);
		}, 60_000);

		it("任务日志下载：请求处理期间运行被清理，回答已过期，没有内容", async () => {
			const { runId, taskId } = await endedRun();
			const rechecked = purgedWhileReading(runId, 2);
			const res = await cp.fetch(`/tasks/${taskId}/logs/download`);
			await rechecked;
			expect(res.status).toBe(410);
			expect(await res.text()).not.toContain(OLD_TEXT);
		}, 60_000);

		it("任务日志下载：没有日志的任务在请求处理期间被清理，回答已过期", async () => {
			const runId = await api.triggerOk(scenario);
			const task: TaskRef = await agent.nextAssign();
			const rechecked = purgedWhileReading(runId, 2);
			const res = await cp.fetch(`/tasks/${task.taskId}/logs/download`);
			await rechecked;
			expect(res.status).toBe(410);
		}, 60_000);

		it("任务日志下载：保留期查询失败时回答服务端错误，打开的日志文件被关闭", async () => {
			const { runId, taskId } = await endedRun();
			const file = join(cp.dataDir, "logs", runId, `${taskId}.jsonl`);
			const actual = Retention.prototype.isPurged;
			let calls = 0;
			vi.spyOn(Retention.prototype, "isPurged").mockImplementation(async function (
				this: Retention,
				id: string,
			) {
				if (id === runId) {
					calls += 1;
					if (calls === 2) throw new Error("查询失败");
				}
				return actual.call(this, id);
			});
			const before = opened.streams.length;
			const res = await cp.fetch(`/tasks/${taskId}/logs/download`);
			expect(res.status).toBe(500);
			await res.text();
			const files = opened.streams.slice(before).filter((s) => s.path === file);
			expect(files).toHaveLength(1);
			const [source] = files as [ReadStream];
			expect(source.destroyed).toBe(true);
			if (!source.closed) await once(source, "close");
		}, 60_000);
	});

	it("任务日志下载：响应不接收日志流时回答服务端错误，打开的日志文件被关闭", async () => {
		const { runId, taskId } = await endedRun();
		const file = join(cp.dataDir, "logs", runId, `${taskId}.jsonl`);
		appendFileSync(file, readFileSync(file, "utf8").repeat(20_000));
		const reply = createRequire(import.meta.url)("fastify/lib/reply.js") as {
			prototype: { send: (this: unknown, payload: unknown) => unknown };
		};
		const actual = reply.prototype.send;
		vi.spyOn(reply.prototype, "send").mockImplementation(function (this: unknown, payload) {
			if (payload instanceof Readable) throw new Error("响应不接收");
			return actual.call(this, payload);
		});
		const before = opened.streams.length;
		const res = await cp.fetch(`/tasks/${taskId}/logs/download`);
		expect(res.status).toBe(500);
		await res.text();
		const files = opened.streams.slice(before).filter((s) => s.path === file);
		expect(files).toHaveLength(1);
		const [source] = files as [ReadStream];
		expect(source.destroyed).toBe(true);
		if (!source.closed) await once(source, "close");
	}, 60_000);

	describe("保留期清理之后的写入", () => {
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
				telemetry: new TelemetryAcks({ clock: cp.clock }),
			});

		it.each([
			["清理进行中", "purge_started_at"],
			["清理完成", "purged_at"],
		])(
			"%s：系统写的行和 Agent 发来的日志都不再写入，日志目录不会重新出现",
			async (_name, column) => {
				const { runId, taskId, task, dir } = await runningRun();
				const before = await logCounts(taskId);
				await sql(`update runs set ${column} = now() where id = $1`, [runId]);
				rmSync(dir, { recursive: true, force: true });

				await ownLogs().appendSystem(taskId, "warn", "清理后的系统行");
				agent.logs(task, [[3, "清理后的日志"]]);
				await agent.sync();

				expect(await gone(dir)).toBe(true);
				expect(await logCounts(taskId)).toEqual(before);
			},
			60_000,
		);

		it("没有清理过的运行：系统写的行照常写入", async () => {
			const { taskId } = await runningRun();
			const before = await logCounts(taskId);
			await ownLogs().appendSystem(taskId, "warn", "系统行");
			expect((await logCounts(taskId)).log_seq).toBe(before.log_seq + 1);
		}, 60_000);
	});
});
