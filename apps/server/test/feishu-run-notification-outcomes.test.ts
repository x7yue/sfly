// 运行通知入队遇到各种结果（#1185）：
// - 这条通知自己写不进去（数据库报别的错）：运行照常结束，这次不发，别的通知不受影响；
// - 数据库繁忙：运行没有结束，也没有消息；之后再来一次，运行结束、消息入队；
// - 连接断了：错误照常往外抛，运行没有结束；
// - 几个运行同时结束：通知按机器人名从小到大入队，同一个机器人的几条保持原来的先后；其中一条写不进去，其余照常。
// 数据库是真的；消息表上装一个触发器，按 probe_mode 表里的内容让插入失败。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { runs } from "../src/db/schema.js";
import type { Step } from "../src/engine/step.js";
import { EngineNotifications, noPendingNotifications } from "../src/feishu/engine-notifications.js";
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
			`create table probe_mode (code text not null, bot text);
			 create function probe_fail() returns trigger language plpgsql as $$
				declare c text;
				begin
					select code into c from probe_mode where bot is null or bot = new.bot_name limit 1;
					if c = 'kill' then perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(5);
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

	/** 让往消息表插入失败：不给机器人名就是所有机器人，给了只是这一个。 */
	const mode = async (code: string | null, bot: string | null = null) => {
		await admin.query("delete from probe_mode");
		if (code !== null) await admin.query("insert into probe_mode values ($1, $2)", [code, bot]);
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
	const logged = () => errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const messageCount = async () =>
		(await admin.query<{ n: number }>("select count(*)::int as n from feishu_messages")).rows[0]?.n;

	it.each([
		["没等到别的写做完", "55P03"],
		["写入没有完成", "40P01"],
	])("数据库繁忙（%s）：运行没有结束、没有消息；之后再来一次，运行结束、消息入队", async (_name, code) => {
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
		expect(logged()).not.toMatch(/run notification: not sent for run/);

		await mode(null);
		expect((await api.cancel(runId)).status).toBe(200);
		expect(await runRow(runId)).toMatchObject({ status: "cancelled", notification_bot: "ops" });
		await eventually(() => expect(feishu.requests).toHaveLength(1));
	});

	it("这条通知自己写不进去（别的错）：运行照常结束，这次不发，别的运行的通知照常发", async () => {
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
		expect(logged()).toMatch(/run notification: not sent for run/);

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

	/** 几个运行在同一个 step 里同时结束；返回通知出错的运行。 */
	const finishTogether = async (triggered: string[]) => {
		const failed: Array<{ runId: string; code: string | undefined }> = [];
		const database = openDatabase(cp.database.url, () => {});
		try {
			const notifications = new EngineNotifications({
				delivery: { wake: () => Promise.resolve() },
				runUrl: () => undefined,
				onError: (error, runId) => failed.push({ runId, code: codeOf(error) }),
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
		return failed;
	};
	const codeOf = (error: unknown): string | undefined => {
		for (let e: unknown = error; e instanceof Error; e = e.cause) {
			const code = (e as { code?: unknown }).code;
			if (typeof code === "string") return code;
		}
		return undefined;
	};
	const queuedMessages = async () =>
		(
			await admin.query<{ run_id: string; bot_name: string }>(
				"select run_id, bot_name from feishu_messages order by seq",
			)
		).rows.map((r) => [r.bot_name, r.run_id]);

	it("几个运行同时结束：通知按机器人名从小到大入队，同一个机器人的几条保持原来的先后", async () => {
		await api.createFeishuBot("alpha", feishu.webhookUrl("alpha-token"));
		const ids = [
			await scenario("甲", "ops"),
			await scenario("乙", "alpha"),
			await scenario("丙", "ops"),
		];
		const triggered: string[] = [];
		for (const id of ids) triggered.push(await api.triggerOk(id));
		expect(await finishTogether(triggered)).toEqual([]);
		expect(await queuedMessages()).toEqual([
			["alpha", triggered[1]],
			["ops", triggered[0]],
			["ops", triggered[2]],
		]);
	});

	it.each([
		["排在前面的写不进去", "alpha", "ops"],
		["排在后面的写不进去", "ops", "alpha"],
	])("几个运行同时结束，%s：另一条照常入队，只有这一条没有发，日志恰好一条", async (_name, failing, working) => {
		await api.createFeishuBot("alpha", feishu.webhookUrl("alpha-token"));
		const failingRun = await api.triggerOk(await scenario("甲", failing));
		const workingRun = await api.triggerOk(await scenario("乙", working));
		await mode("23514", failing);
		const failed = await finishTogether([failingRun, workingRun]);

		expect(failed).toEqual([{ runId: failingRun, code: "23514" }]);
		expect(await queuedMessages()).toEqual([[working, workingRun]]);
		expect(await runRow(failingRun)).toMatchObject({ notification_bot: null });
		expect(await runRow(workingRun)).toMatchObject({ notification_bot: working });
	});
});
