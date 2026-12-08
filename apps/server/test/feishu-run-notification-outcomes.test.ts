// 运行通知写进发送队列时遇到各种结果（#1185）：
// - 这条通知自己写不进去（数据库报别的错）：运行照常结束，这次不发，别的运行的通知不受影响；
// - 数据库繁忙（没等到别的写做完、被数据库中止）：整个事务回滚，运行没有结束，也没有消息；之后再来一次，运行结束、消息入队；
// - 连接断了：事务不能用了，错误照常往外抛，运行没有结束；
// - 一个事务里有几条通知：按机器人名从小到大入队，同一个机器人的几条保持原来的先后。
// 数据库是真的；消息表上装一个触发器，按 probe_mode 表里的内容让插入失败。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { runs } from "../src/db/schema.js";
import type { Step } from "../src/engine/step.js";
import { EngineNotifications, noPendingNotifications } from "../src/feishu/engine-notifications.js";
import { enqueueFeishuMessage, lockReferencedRows } from "../src/feishu/feishu-queue.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("运行通知入队的各种结果", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let feishu: FakeFeishu;
	let agent: FakeAgent;
	let admin: pg.Client;
	let errors: MockInstance<typeof console.error>;

	beforeEach(async () => {
		cp = await startTestControlPlane({ logger: true });
		errors = vi.spyOn(console, "error").mockImplementation(() => {});
		api = new ApiClient(cp);
		feishu = await startFakeFeishu();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await api.createFeishuBot("ops", feishu.webhookUrl("ops-token"));
		// 一个空位：第二个运行的任务排着队，取消它时运行立刻结束。
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 1 });
		admin = new pg.Client({ connectionString: cp.database.url });
		await admin.connect();
		await admin.query(
			`create table probe_mode (code text not null);
			 create function probe_fail() returns trigger language plpgsql as $$
				declare c text;
				begin
					select code into c from probe_mode limit 1;
					if c = 'kill' then perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(5);
					elsif c = 'sleep' then perform pg_sleep(0.6);
					elsif c is not null then raise exception 'probe' using errcode = c;
					end if;
					return new;
				end $$;
			 create trigger probe_feishu_messages before insert on feishu_messages
				for each row execute function probe_fail()`,
		);
	});
	afterEach(async () => {
		errors.mockRestore();
		await admin.end();
		await agent.disconnect();
		await feishu.close();
		await cp.close();
	});

	const mode = async (code: string | null) => {
		await admin.query("delete from probe_mode");
		if (code !== null) await admin.query("insert into probe_mode values ($1)", [code]);
	};
	const scenario = async (name: string, bot = "ops") => {
		const id = await api.orchestrationWith(DOCUMENT, name);
		const res = await api.patch(`/orchestrations/${id}`, {
			run_notification: { bot, trigger: "failed_or_cancelled" },
		});
		expect(res.status, await res.clone().text()).toBe(200);
		return id;
	};
	/** 先占住唯一的空位，再触发：返回排着队的那个运行。 */
	const queuedRun = async (id: string) => {
		const blocker = await api.triggerOk(await api.orchestrationWith(DOCUMENT, "占位"));
		await agent.nextAssign();
		const runId = await api.triggerOk(id);
		return { blocker, runId };
	};
	const runRow = async (runId: string) =>
		(
			await admin.query(
				"select status, notification_bot, notification_not_sent from runs where id = $1",
				[runId],
			)
		).rows[0];
	const messageCount = async () =>
		(await admin.query<{ n: number }>("select count(*)::int as n from feishu_messages")).rows[0]?.n;

	it.each([
		["没等到别的写做完", "55P03"],
		["被数据库中止", "40P01"],
	])("数据库繁忙（%s）：整个事务回滚，运行没有结束、没有消息；之后再来一次，运行结束、消息入队", async (_name, code) => {
		const { runId } = await queuedRun(await scenario("订单压测"));
		await mode(code);
		const refused = await api.cancel(runId);
		expect(refused.status, await refused.clone().text()).toBe(503);
		expect(await runRow(runId)).toMatchObject({
			status: "running",
			notification_bot: null,
			notification_not_sent: null,
		});
		expect(await messageCount()).toBe(0);

		await mode(null);
		expect((await api.cancel(runId)).status).toBe(200);
		expect(await runRow(runId)).toMatchObject({ status: "cancelled", notification_bot: "ops" });
		await eventually(() => expect(feishu.requests).toHaveLength(1));
	});

	it("这条通知自己写不进去（别的错）：运行照常结束，这次不发，别的运行的通知不受影响", async () => {
		const id = await scenario("订单压测");
		const first = await queuedRun(id);
		await mode("23514");
		expect((await api.cancel(first.runId)).status).toBe(200);
		expect(await runRow(first.runId)).toMatchObject({
			status: "cancelled",
			notification_bot: null,
			notification_not_sent: null,
		});
		expect(await messageCount()).toBe(0);
		expect(feishu.requests).toHaveLength(0);
		expect(errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n")).toMatch(
			/run notification: not sent for run/,
		);

		await mode(null);
		const second = await api.triggerOk(id);
		expect((await api.cancel(second)).status).toBe(200);
		expect(await runRow(second)).toMatchObject({ status: "cancelled", notification_bot: "ops" });
		await eventually(() => expect(feishu.requests).toHaveLength(1));
	});

	it("连接断了：错误照常往外抛，运行没有结束，没有消息", async () => {
		const { runId } = await queuedRun(await scenario("订单压测"));
		await mode("kill");
		const failed = await api.cancel(runId);
		expect(failed.status).toBeGreaterThanOrEqual(500);
		await mode(null);
		expect(await runRow(runId)).toMatchObject({ status: "running", notification_bot: null });
		expect(await messageCount()).toBe(0);
		expect((await api.cancel(runId)).status).toBe(200);
		await eventually(() => expect(feishu.requests).toHaveLength(1));
	}, 30_000);

	it("同一个运行上，另一个事务正在给同一个机器人入队：这一次取消照常结束，两条消息都入队，没有 503", async () => {
		const { runId } = await queuedRun(await scenario("订单压测"));
		const taskId = (await admin.query("select id from tasks where run_id = $1", [runId])).rows[0]
			?.id as string;
		await mode("sleep");
		const database = openDatabase(cp.database.url, () => {});
		try {
			const other = database.db.transaction(async (tx) => {
				await lockReferencedRows(tx, { runId, taskId });
				await enqueueFeishuMessage(tx, {
					project: DEFAULT_PROJECT,
					botName: "ops",
					source: "notify",
					runId,
					taskId,
					body: { msg_type: "text", content: { text: "m" } },
					now: cp.clock.now(),
				});
			});
			await eventually(async () => {
				const { rows } = await admin.query(
					"select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'",
				);
				expect(rows.length).toBeGreaterThan(0);
			});
			const cancelled = await api.cancel(runId);
			await other;
			expect(cancelled.status, await cancelled.clone().text()).toBe(200);
		} finally {
			await database.close();
		}
		expect(await runRow(runId)).toMatchObject({ status: "cancelled", notification_bot: "ops" });
		expect(await messageCount()).toBe(2);
	}, 30_000);

	it("一个事务里有几条通知：按机器人名从小到大入队，同一个机器人的几条保持原来的先后", async () => {
		await api.createFeishuBot("alpha", feishu.webhookUrl("alpha-token"));
		const ids = [
			await scenario("甲", "ops"),
			await scenario("乙", "alpha"),
			await scenario("丙", "ops"),
		];
		const triggered: string[] = [];
		for (const id of ids) triggered.push(await api.triggerOk(id));
		const database = openDatabase(cp.database.url, () => {});
		try {
			const notifications = new EngineNotifications({
				delivery: { wake: () => {} },
				runUrl: () => undefined,
				onError: (error) => {
					throw error;
				},
			});
			await database.db.transaction(async (tx) => {
				const step = {
					tx,
					now: cp.clock.now(),
					notifications: noPendingNotifications(),
					beforeCommit: [],
				} as unknown as Step;
				for (const runId of triggered) {
					const [run] = await tx.select().from(runs).where(sql`${runs.id} = ${runId}`);
					if (!run) throw new Error("没有这个运行");
					await notifications.runFinished(step, { run, status: "failed" });
				}
				for (const last of step.beforeCommit) await last(step);
			});
		} finally {
			await database.close();
		}
		const { rows } = await admin.query<{ run_id: string; bot_name: string }>(
			"select run_id, bot_name from feishu_messages order by seq",
		);
		expect(rows.map((r) => [r.bot_name, r.run_id])).toEqual([
			["alpha", triggered[1]],
			["ops", triggered[0]],
			["ops", triggered[2]],
		]);
	});
});
