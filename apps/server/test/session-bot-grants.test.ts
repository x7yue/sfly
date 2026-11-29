// 会话触发的运行只往会话勾选了的机器人发消息（#495 第 3 部分，设计评论第 5 节）：运行通知和 ctx.notify 进入发送队列时
// 按会话此刻的勾选判断，没勾选的不入队，运行通知记「未发送：原因」、ctx.notify 在任务日志里写一行 warn；会话结束之后按结束时的
// 勾选；发起人此刻在项目里没有「运行」范围（降为只读、移出项目）时一律不发；已入队的照常投递；重试里的 ctx.notify 按那时的勾选。
// 人触发的运行不受限制。真实控制面、真实 PostgreSQL、假 Agent、假飞书 Webhook；会话和会话令牌直接写库造。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const OPS = "tok-ops-5d2e81aa";
const DEV = "tok-dev-0c4f77b1";
const JSON_HEADERS = { "content-type": "application/json" };

/** alert(bot: FeishuBot)：sfly build 生成的元信息。 */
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

/** 入口 → alert（在 runner 上，机器人 `bot`；`retries` 给了时失败后重试）。 */
const scenario = (bot: string, retries?: number) => ({
	default_agent: "runner",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{
			id: "alert",
			kind: "package",
			package: "alerts",
			node: "alert",
			inputs: { bot },
			...(retries === undefined ? {} : { retries }),
		},
	],
	edges: [{ from: "entry", to: "alert", kind: "chain" }],
	packages: { alerts: "1.0.0" },
});

interface LogLine {
	level: string;
	text: string;
}

describe("会话触发的运行只往勾选了的机器人发消息", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let accounts: TestAccounts;
	let feishu: FakeFeishu;
	let runner: FakeAgent;
	let editor: string;
	let db: pg.Client;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		feishu = await startFakeFeishu();
		expect(
			(await cp.fetch("/projects/default/packages", publishInit(packageArchive(metadata)))).status,
		).toBe(201);
		await api.createFeishuBot("ops", feishu.webhookUrl(OPS));
		await api.createFeishuBot("dev", feishu.webhookUrl(DEV));
		runner = await FakeAgent.connect(cp.grpcUrl, { name: "runner", slots: 4 });
		editor = await accounts.user("bot_grants_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
	});
	afterEach(async () => {
		await runner.disconnect();
		await feishu.close();
		await db.end();
		await accounts.close();
		await cp.close();
	});

	const query = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
	/** 编辑者的一个会话：勾选了 runner（才能触发）和 `bots`，返回会话 ID 和会话令牌。 */
	const session = async (bots: string[]) => {
		const sessionId = await accounts.session(editor, "default", { title: "联调" });
		await accounts.grantAgent(sessionId, "runner");
		for (const bot of bots) await accounts.grantBot(sessionId, bot);
		const token = await accounts.sessionTokenIn(sessionId, editor, "default", {
			scopes: ["read", "run", "edit"],
		});
		return { sessionId, token };
	};
	/** 用会话令牌触发场景，返回运行 ID 和派给 runner 的任务。 */
	const triggerAs = async (token: string, id: string) => {
		const res = await cp.fetch(`/orchestrations/${id}/runs`, {
			method: "POST",
			headers: { ...JSON_HEADERS, ...bearer(token) },
			body: JSON.stringify({ params: {} }),
		});
		expect(res.status, await res.clone().text()).toBe(201);
		const { id: runId } = (await res.json()) as { id: string };
		return { runId, task: await runner.nextAssign() };
	};
	const notify = (task: AssignedTask, bot: string, text: string) =>
		runner.send({
			case: "notification",
			value: {
				taskId: task.taskId,
				attempt: task.attempt,
				eventJson: JSON.stringify({ type: "notify", ts: Date.UTC(2026, 0, 1), bot, text }),
			},
		});
	/** 等任务日志里出现含 `text` 的 warn。 */
	const warned = async (taskId: string, text: string) =>
		eventually(async () => {
			const { lines } = await api.getJson<{ lines: LogLine[] }>(`/tasks/${taskId}/logs`);
			expect(lines.some((l) => l.level === "warn" && l.text.includes(text))).toBe(true);
		});
	/** 发送队列里这次运行的消息：按入队顺序的（机器人、状态）。 */
	const queued = async (runId: string) =>
		(
			await query("select bot_name, status from feishu_messages where run_id = $1 order by seq", [
				runId,
			])
		).map((r) => `${r.bot_name}:${r.status}`);
	const NOT_GRANTED = "不在会话的勾选里";
	const NO_RUN_SCOPE = "没有「运行」范围";

	it("人触发的不受限制：没有会话也照常发", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		const runId = await api.triggerOk(id);
		const task = await runner.nextAssign();
		notify(task, "ops", "人触发");
		await eventually(async () => expect(await queued(runId)).toEqual(["ops:delivered"]));
		await runner.succeed(task);
	});

	it("ctx.notify：发给勾选了的照常入队；没勾选的不入队，任务日志写明原因", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		const { token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		notify(task, "ops", "勾选了");
		await eventually(async () => expect(await queued(runId)).toEqual(["ops:delivered"]));

		// dev 没勾选：用一个把 dev 传给节点的场景（任务的名单里有它），只差会话的勾选。
		const other = await api.orchestrationWith(scenario("dev"));
		const second = await triggerAs(token, other);
		notify(second.task, "dev", "没勾选");
		await warned(second.task.taskId, `飞书机器人「dev」${NOT_GRANTED}`);
		expect(await queued(second.runId)).toEqual([]);
		expect(feishu.requests.filter((r) => r.path.includes(DEV))).toEqual([]);
		await runner.succeed(task);
		await runner.succeed(second.task);
	});

	it("运行通知：机器人没勾选时不入队，运行上记「未发送：机器人不在会话的勾选里」；勾选了的照常发", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		expect(
			(await api.patch(`/orchestrations/${id}`, { run_notification: { bot: "dev" } })).status,
		).toBe(200);
		const refused = await session(["ops"]);
		const first = await triggerAs(refused.token, id);
		await runner.fail(first.task);
		await eventually(async () =>
			expect((await api.run(first.runId)).run_notification).toEqual({
				status: "not_sent",
				bot: "dev",
				reason: "机器人不在会话的勾选里",
			}),
		);
		expect(await queued(first.runId)).toEqual([]);

		const allowed = await session(["dev"]);
		const second = await triggerAs(allowed.token, id);
		await runner.fail(second.task);
		await eventually(async () => expect(await queued(second.runId)).toEqual(["dev:delivered"]));
	});

	it("运行中途撤掉勾选：之后的 ctx.notify 不入队，撤掉之前已经入队的照常投递", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		const { sessionId, token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		// 第一条投递时飞书慢一点回应：撤掉勾选的时候它已经入队、正在投递。
		feishu.replyTo(OPS, { delayMs: 1500 });
		notify(task, "ops", "撤掉之前");
		await eventually(() => expect(feishu.requests).toHaveLength(1));
		await query("delete from session_feishu_bots where session_id = $1", [sessionId]);
		notify(task, "ops", "撤掉之后");
		await warned(task.taskId, `飞书机器人「ops」${NOT_GRANTED}`);
		await eventually(async () => expect(await queued(runId)).toEqual(["ops:delivered"]));
		expect(feishu.requests).toHaveLength(1);
		await runner.succeed(task);
	});

	it("会话结束之后运行还在跑：按结束时的勾选发", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		const { sessionId, token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		await query("update sessions set status = 'ended' where id = $1", [sessionId]);
		notify(task, "ops", "会话已结束");
		await eventually(async () => expect(await queued(runId)).toEqual(["ops:delivered"]));
		await runner.succeed(task);
	});

	it("发起人被降为只读、会话还没结束：勾选了的也不发，运行通知同样不发", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		expect(
			(await api.patch(`/orchestrations/${id}`, { run_notification: { bot: "ops" } })).status,
		).toBe(200);
		const { token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		await query("update project_members set role = 'read_only' where user_id = $1", [editor]);
		notify(task, "ops", "降为只读");
		await warned(task.taskId, NO_RUN_SCOPE);
		await runner.fail(task);
		await eventually(async () =>
			expect((await api.run(runId)).run_notification).toEqual({
				status: "not_sent",
				bot: "ops",
				reason: "会话的发起人没有「运行」范围",
			}),
		);
		expect(await queued(runId)).toEqual([]);
	});

	it("发起人被移出项目、会话还没结束：勾选了的也不发", async () => {
		const id = await api.orchestrationWith(scenario("ops"));
		const { token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		await query("delete from project_members where user_id = $1", [editor]);
		notify(task, "ops", "移出项目");
		await warned(task.taskId, NO_RUN_SCOPE);
		expect(await queued(runId)).toEqual([]);
		await runner.succeed(task);
	});

	it("重试时机器人已被撤掉勾选：重试里的 ctx.notify 不发（第一次尝试里的照常发了）", async () => {
		const id = await api.orchestrationWith(scenario("ops", 1));
		const { sessionId, token } = await session(["ops"]);
		const { runId, task } = await triggerAs(token, id);
		notify(task, "ops", "第一次尝试");
		await eventually(async () => expect(await queued(runId)).toEqual(["ops:delivered"]));
		await runner.fail(task);
		const retry = await runner.nextAssign();
		expect(retry.attempt).toBe(2);
		await query("delete from session_feishu_bots where session_id = $1", [sessionId]);
		notify(retry, "ops", "重试");
		await warned(retry.taskId, `飞书机器人「ops」${NOT_GRANTED}`);
		expect(await queued(runId)).toEqual(["ops:delivered"]);
		await runner.succeed(retry);
	});
});
