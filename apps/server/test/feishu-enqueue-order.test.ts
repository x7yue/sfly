// 飞书消息入队和别的事务同时进行时，两边都能做完，不会互相等住（#1185）。
// 现在的次序：先处理消息引用的全部行（运行在前、任务在后），最后才入队。
// 每个场景先确认夹具有效，再验证两边都能做完。
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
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

describe("飞书消息入队：先取行、最后才排队", () => {
	let cp: TestControlPlane;
	let feishu: FakeFeishu;
	let database: Database;
	let agent: FakeAgent;
	let admin: pg.Client;
	let runs: Array<{ run: string; task: string }>;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		feishu = await startFakeFeishu();
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		await api.createFeishuBot("ops", feishu.webhookUrl("ops-token"));
		database = openDatabase(cp.database.url, () => {});
		admin = new pg.Client({ connectionString: cp.database.url });
		await admin.connect();
		runs = [];
		for (let i = 0; i < 2; i++) {
			const run = await api.triggerOk(await api.orchestrationWith(DOCUMENT, `场景${i}`));
			const task = (await admin.query("select id from tasks where run_id = $1", [run])).rows[0]
				?.id as string;
			runs.push({ run, task });
		}
		// 消息表上每次插入前停一会儿。
		await admin.query(
			`create function probe_sleep() returns trigger language plpgsql as $$
				begin perform pg_sleep(0.6); return new; end $$;
			 create trigger probe_feishu_messages_insert before insert on feishu_messages
				for each row execute function probe_sleep()`,
		);
	});
	afterEach(async () => {
		await agent.disconnect();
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
	/** 有一个事务停在消息表的插入前。 */
	const insertSleeping = () =>
		eventually(async () => {
			const { rows } = await admin.query(
				"select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'",
			);
			expect(rows.length).toBeGreaterThan(0);
		});
	const queued = async () =>
		(await admin.query<{ n: number }>("select count(*)::int as n from feishu_messages")).rows[0]?.n;

	/** 开一个事务做 `work`，做完就提交；返回事务的结果（`ok` 或数据库的错误码）。 */
	function open(
		work: (tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0]) => Promise<void>,
	) {
		const done = outcome(database.db.transaction(work));
		return { done };
	}

	describe("ctx.notify 的事务和另一个改同一个运行的事务同时进行", () => {
		it("对照：夹具有效（一）", async () => {
			const { run, task } = target(0);
			const notify = open((tx) => enqueueFeishuMessage(tx, message(run, task)));
			await insertSleeping();
			const other = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${run} for update`);
				await enqueueFeishuMessage(tx, message(run));
			});
			const results = await Promise.all([notify.done, other.done]);
			expect(results.filter((r) => r === "40P01")).toHaveLength(1);
		}, 30_000);

		it("两边都成功，两条消息都入队", async () => {
			const { run, task } = target(0);
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: run, taskId: task });
				await enqueueFeishuMessage(tx, message(run, task));
			});
			await insertSleeping();
			const other = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${run} for update`);
				await lockReferencedRows(tx, { runId: run });
				await enqueueFeishuMessage(tx, message(run));
			});
			expect(await Promise.all([notify.done, other.done])).toEqual(["ok", "ok"]);
			expect(await queued()).toBe(2);
		}, 30_000);
	});

	describe("一个事务给第一个运行入队、再改第二个运行，另一个事务已经在改第二个运行", () => {
		it("对照：夹具有效（二）", async () => {
			const first = target(0);
			const second = target(1);
			const several = open(async (tx) => {
				await enqueueFeishuMessage(tx, message(first.run));
				await tx.execute(sql`select id from runs where id = ${second.run} for update`);
			});
			await insertSleeping();
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: second.run, taskId: second.task });
				await enqueueFeishuMessage(tx, message(second.run, second.task));
			});
			const results = await Promise.all([several.done, notify.done]);
			expect(results.filter((r) => r === "40P01")).toHaveLength(1);
		}, 30_000);

		it("两边都成功，两条消息都入队", async () => {
			const first = target(0);
			const second = target(1);
			const several = open(async (tx) => {
				await tx.execute(sql`select id from runs where id = ${second.run} for update`);
				await lockReferencedRows(tx, { runId: first.run });
				await enqueueFeishuMessage(tx, message(first.run));
			});
			await insertSleeping();
			const notify = open(async (tx) => {
				await lockReferencedRows(tx, { runId: second.run, taskId: second.task });
				await enqueueFeishuMessage(tx, message(second.run, second.task));
			});
			expect(await Promise.all([several.done, notify.done])).toEqual(["ok", "ok"]);
			expect(await queued()).toBe(2);
		}, 30_000);
	});
});
