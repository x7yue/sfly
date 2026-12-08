// 飞书消息入队和别的事务同时进行时，两边都能做完（#1185）。
// 次序：先处理消息引用的全部行（运行在前、任务在后），最后才入队。
// 前两组：每个场景先确认夹具有效，再验证两边都能做完；最后一组走真实的任务通知和取消请求。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { enqueueFeishuMessage, lockReferencedRows } from "../src/feishu/feishu-queue.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const GATE = 7001;

/** alert(bot: FeishuBot)：节点可以通过这个参数给机器人发通知。 */
const metadata = packageMetadata({
	name: "alerts",
	version: "1.0.0",
	nodes: [
		{
			name: "alert",
			title: "告警",
			entry: "alerts:alert",
			inputs: {
				type: "object",
				properties: { bot: { type: "string", "x-sfly-type": "feishu_bot" } },
				required: ["bot"],
				order: ["bot"],
			},
			outputs: { type: "object", properties: {} },
		},
	],
});
const DOCUMENT = {
	default_agent: "runner",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "alert", kind: "package", package: "alerts", node: "alert", inputs: { bot: "ops" } },
	],
	edges: [{ from: "entry", to: "alert", kind: "chain" }],
	packages: { alerts: "1.0.0" },
};

const codeOf = (error: unknown): string | undefined => {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return undefined;
};
const outcome = (promise: Promise<unknown>) =>
	promise.then(
		() => "ok",
		(error: unknown) => codeOf(error) ?? "error",
	);

describe("飞书消息入队和别的写同时进行", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let feishu: FakeFeishu;
	let database: Database;
	let runner: FakeAgent;
	let admin: pg.Client;
	let runs: Array<{ run: string; task: string; assigned: AssignedTask }>;

	beforeEach(async () => {
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: 20_000 },
			sessionWriteLockTimeoutMs: 4_000,
		});
		api = new ApiClient(cp);
		feishu = await startFakeFeishu();
		expect(
			(await cp.fetch("/projects/default/packages", publishInit(packageArchive(metadata)))).status,
		).toBe(201);
		await api.createFeishuBot("ops", feishu.webhookUrl("ops-token"));
		runner = await FakeAgent.connect(cp.grpcUrl, { name: "runner", slots: 4 });
		database = openDatabase(cp.database.url, () => {});
		admin = new pg.Client({ connectionString: cp.database.url });
		await admin.connect();
		runs = [];
		for (let i = 0; i < 2; i++) {
			const id = await api.orchestrationWith(DOCUMENT, `场景${i}`);
			const patched = await api.patch(`/orchestrations/${id}`, {
				run_notification: { bot: "ops", trigger: "failed_or_cancelled" },
			});
			expect(patched.status, await patched.clone().text()).toBe(200);
			const run = await api.triggerOk(id);
			const assigned = await runner.nextAssign();
			runs.push({ run, task: assigned.taskId, assigned });
		}
		await admin.query(
			`create function probe_gate() returns trigger language plpgsql as $$
				begin perform pg_advisory_xact_lock(${GATE}); return new; end $$;
			 create trigger probe_feishu_messages_insert before insert on feishu_messages
				for each row execute function probe_gate()`,
		);
		await admin.query("select pg_advisory_lock($1)", [GATE]);
	});
	afterEach(async () => {
		await admin.query("select pg_advisory_unlock_all()");
		await runner.disconnect();
		await admin.end();
		await database.close();
		await feishu.close();
		await cp.close();
	});

	const target = (index: number) => {
		const found = runs[index];
		if (!found) throw new Error("没有这个运行");
		return found;
	};
	const message = (runId: string, taskId?: string) => ({
		project: DEFAULT_PROJECT,
		botName: "ops",
		source: taskId === undefined ? ("run_notification" as const) : ("notify" as const),
		runId,
		...(taskId !== undefined && { taskId }),
		body: { msg_type: "text", content: { text: `m-${runId.slice(0, 4)}` } },
		now: cp.clock.now(),
	});
	/** 等到数据库里至少有 n 个连接在等锁。 */
	const waiting = (n: number) =>
		eventually(async () => {
			const { rows } = await admin.query<{ n: number }>(
				"select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
			);
			expect(rows[0]?.n).toBeGreaterThanOrEqual(n);
		}, 15_000);
	const release = () => admin.query("select pg_advisory_unlock($1)", [GATE]);
	const queued = async () =>
		(await admin.query<{ n: number }>("select count(*)::int as n from feishu_messages")).rows[0]?.n;
	const deadlocks = async () =>
		(
			await admin.query<{ n: number }>(
				"select deadlocks::int as n from pg_stat_database where datname = current_database()",
			)
		).rows[0]?.n;

	/** 开一个事务做 `work`，做完就提交；返回事务的结果（`ok` 或数据库的错误码）。 */
	const open = (
		work: (tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0]) => Promise<void>,
	) => outcome(database.db.transaction(work));

	describe("任务通知和另一个改同一个运行的事务", () => {
		it("对照：夹具有效（一）", async () => {
			const { run, task } = target(0);
			const notify = open((tx) => enqueueFeishuMessage(tx, message(run, task)));
			await waiting(1);
			const other = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${run} for update`);
				await enqueueFeishuMessage(tx, message(run));
			});
			await waiting(2);
			await release();
			const results = await Promise.all([notify, other]);
			expect(results.filter((r) => r === "40P01")).toHaveLength(1);
		}, 30_000);

		it("现在的次序：两个事务都完成，两条消息都入队", async () => {
			const { run, task } = target(0);
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: run, taskId: task });
				await enqueueFeishuMessage(tx, message(run, task));
			});
			await waiting(1);
			const other = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${run} for update`);
				await lockReferencedRows(tx, { runId: run });
				await enqueueFeishuMessage(tx, message(run));
			});
			await waiting(2);
			await release();
			expect(await Promise.all([notify, other])).toEqual(["ok", "ok"]);
			expect(await queued()).toBe(2);
		}, 30_000);
	});

	describe("一个事务给第一个运行入队、再改第二个运行，另一个事务在通知第二个运行", () => {
		it("对照：夹具有效（二）", async () => {
			const first = target(0);
			const second = target(1);
			const several = open(async (tx) => {
				await enqueueFeishuMessage(tx, message(first.run));
				await tx.execute(sql`select id from runs where id = ${second.run} for update`);
			});
			await waiting(1);
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: second.run, taskId: second.task });
				await enqueueFeishuMessage(tx, message(second.run, second.task));
			});
			await waiting(2);
			await release();
			const results = await Promise.all([several, notify]);
			expect(results.filter((r) => r === "40P01")).toHaveLength(1);
		}, 30_000);

		it("现在的次序：两个事务都完成，两条消息都入队", async () => {
			const first = target(0);
			const second = target(1);
			const several = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${second.run} for update`);
				await lockReferencedRows(tx, { runId: first.run });
				await enqueueFeishuMessage(tx, message(first.run));
			});
			await waiting(1);
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: second.run, taskId: second.task });
				await enqueueFeishuMessage(tx, message(second.run, second.task));
			});
			await waiting(2);
			await release();
			expect(await Promise.all([several, notify])).toEqual(["ok", "ok"]);
			expect(await queued()).toBe(2);
		}, 30_000);
	});

	describe("节点的通知和取消请求", () => {
		it("取消后，节点的通知和运行的通知都可见，取消成功", async () => {
			const { run, assigned } = target(0);
			expect((await api.cancel(run)).status).toBe(200);
			const before = await deadlocks();

			runner.send({
				case: "notification",
				value: {
					taskId: assigned.taskId,
					attempt: assigned.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: "ops",
						text: "节点的通知",
					}),
				},
			});
			await waiting(1);
			const cancelled = api.cancel(run);
			await waiting(2);
			await release();

			const res = await cancelled;
			expect(res.status, await res.clone().text()).toBe(200);
			await eventually(async () => {
				const { rows } = await admin.query<{ source: string }>(
					"select source from feishu_messages where run_id = $1 order by source",
					[run],
				);
				expect(rows.map((r) => r.source)).toEqual(["notify", "run_notification"]);
			});
			const { rows } = await admin.query(
				"select status, notification_bot from runs where id = $1",
				[run],
			);
			expect(rows[0]).toMatchObject({ status: "cancelled", notification_bot: "ops" });
			expect(await deadlocks()).toBe(before);
		}, 30_000);
	});

	describe("节点的通知遇到别的写没有做完", () => {
		const notifyEvent = (assigned: AssignedTask, text: string) =>
			runner.send({
				case: "notification",
				value: {
					taskId: assigned.taskId,
					attempt: assigned.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: "ops",
						text,
					}),
				},
			});
		const logTexts = async (taskId: string) =>
			(await api.getJson<{ lines: Array<{ text: string }> }>(`/tasks/${taskId}/logs`)).lines.map(
				(l) => l.text,
			);

		it("这条通知没有发送，任务日志里有说明；放开之后再发就正常入队", async () => {
			const { run, assigned } = target(0);
			await release();
			const holder = new pg.Client({ connectionString: cp.database.url });
			await holder.connect();
			try {
				await holder.query("begin");
				await holder.query("select id from runs where id = $1 for update", [run]);
				notifyEvent(assigned, "第一条");
				await eventually(async () => {
					expect((await logTexts(assigned.taskId)).join("\n")).toMatch(/没有发送/);
				}, 15_000);
				expect(await queued()).toBe(0);
			} finally {
				await holder.query("rollback").catch(() => undefined);
				await holder.end();
			}
			notifyEvent(assigned, "第二条");
			await eventually(() => expect(feishu.requests).toHaveLength(1), 15_000);
			expect(await queued()).toBe(1);
		}, 40_000);
	});
});
