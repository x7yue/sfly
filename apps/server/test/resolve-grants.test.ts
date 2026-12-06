// 会话触发的运行，触发时有一处输入的值查不出来（前面的映射已经把这次触发的解析预算用完），后来派发时才解析出
// 一台没勾选的 Agent / 一个没勾选的飞书机器人：触发照常结束，派发时按运行上的勾选快照核对，没勾选的 Agent 不下发任何东西、
// 任务以配置错误失败，响应、运行记录、日志里都没有它的名字；飞书机器人的有效性检查触发时跳过，发送时再核对。
// 真实控制面、真实 PostgreSQL、假 Agent、假飞书；会话和会话令牌直接写库造。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { ResolveBudget } from "@sfly/orchestration";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRIGGER_RESOLVE_TOTAL_BYTES } from "../src/runs/resolve-limits.js";
import { queryRows, taskRows } from "./support/assign-size-fixture.js";
import { chainOf, orchestration, param, spawn } from "./support/chains.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";

const JSON_HEADERS = { "content-type": "application/json" };
/** 触发用的预算：小到前面那一处映射就把它用完。 */
const TRIGGER_BUDGET = 64 * 1024;
/** 前面那一处映射的长度（比触发的预算大，远小于派发的）。 */
const FIRST = 96 * 1024;
/** 只有一台没有勾选的 Agent / 一个机器人用到这个名字。 */
const HIDDEN = "hidden-zq9x";
const GRANTED = "agent-a";

const nodeInputs = (kind: "agent" | "feishu_bot") =>
	({
		type: "object",
		properties: { target: { type: "string", "x-sfly-type": kind } },
		required: ["target"],
		order: ["target"],
	}) as const;
const packageOf = (name: string, node: string, kind: "agent" | "feishu_bot") =>
	packageMetadata({
		name,
		version: "1.0.0",
		nodes: [
			{
				name: node,
				title: node,
				entry: `${name}:${node}`,
				inputs: nodeInputs(kind),
				outputs: { type: "object", properties: {} },
			},
		],
	});

/**
 * 入口（secret 参数 src）→ 异步节点 first（映射写得很长）→ 异步节点 second（映射取 src）；
 * 两个子流程：first 的里面是普通节点，second 的里面是 `use`（输入 target 取子流程参数 k）。
 */
const document = (use: { package: string; node: string }) => ({
	...orchestration(
		[
			[
				{ id: "entry", kind: "entry", params: [param("src", { secret: true })] },
				spawn("first", { k: "a".repeat(FIRST) }),
				spawn("second", { k: "${{ params.src }}" }),
			],
			[
				{ id: "sub1", kind: "subflow_entry", name: "one", params: [param("k")] },
				{
					id: "plain",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { v: "x" },
				},
			],
			[
				{ id: "sub2", kind: "subflow_entry", name: "two", params: [param("k")] },
				{
					id: "use",
					kind: "package",
					package: use.package,
					node: use.node,
					inputs: { target: "${{ params.k }}" },
				},
			],
		],
		[
			["first", "sub1"],
			["second", "sub2"],
		],
	),
	default_agent: GRANTED,
	packages: { stub: "1.0.0", [use.package]: "1.0.0" },
});

describe("会话触发的运行：触发时查不出来的输入，派发时按勾选的快照核对", () => {
	let rig: Rig;
	let budgets: ResolveBudget[];
	let serverLog: string;
	let accounts: TestAccounts;
	let db: pg.Client;
	let editor: string;
	let granted: FakeAgent;
	let hidden: FakeAgent;
	let feishu: FakeFeishu;

	/** 触发预算被用完的 rig（`exhausting`）或者默认预算的 rig。 */
	const start = async (exhausting: boolean) => {
		budgets = [];
		serverLog = "";
		const stream = new Writable({
			write(chunk, _encoding, done) {
				serverLog += String(chunk);
				done();
			},
		});
		rig = await startRig({
			cp: { logger: { stream } },
			triggerBudget: () => {
				const budget = new ResolveBudget(exhausting ? TRIGGER_BUDGET : TRIGGER_RESOLVE_TOTAL_BYTES);
				budgets.push(budget);
				return budget;
			},
		});
		accounts = new TestAccounts(rig.cp.database.url);
		db = new pg.Client({ connectionString: rig.cp.database.url });
		await db.connect();
		editor = await accounts.user("resolve_grants_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		for (const [name, node, kind] of [
			["pickers", "use", "agent"],
			["alerts", "use", "feishu_bot"],
		] as const) {
			const res = await rig.cp.fetch(
				"/projects/default/packages",
				publishInit(packageArchive(packageOf(name, node, kind))),
			);
			expect(res.status, await res.clone().text()).toBe(201);
		}
		granted = await FakeAgent.connect(rig.cp.grpcUrl, { name: GRANTED, slots: 4 });
		hidden = await FakeAgent.connect(rig.cp.grpcUrl, { name: HIDDEN, slots: 4 });
		feishu = await startFakeFeishu();
	};
	afterEach(async () => {
		await granted?.disconnect();
		await hidden?.disconnect();
		await feishu?.close();
		await db?.end();
		await accounts?.close();
		await rig?.close();
	});

	const scenario = (doc: unknown) => rig.api.orchestrationWith(doc, "grants");
	/** 勾选了 GRANTED（才能触发）的会话，返回会话 ID 和会话令牌。 */
	const session = async () => {
		const sessionId = await accounts.session(editor, "default", { title: "联调" });
		await accounts.grantAgent(sessionId, GRANTED);
		const token = await accounts.sessionTokenIn(sessionId, editor, "default", {
			scopes: ["read", "run", "edit"],
		});
		return { sessionId, token };
	};
	const trigger = (id: string, token: string, src: string) =>
		rig.cp.fetch(`/orchestrations/${id}/runs`, {
			method: "POST",
			headers: { ...JSON_HEADERS, ...bearer(token) },
			body: JSON.stringify({ params: { src } }),
		});
	const operationsOf = async (sessionId: string) =>
		(
			await queryRows(
				rig.cp.database.url,
				"select 1 from pending_operations where session_id = $1",
				[sessionId],
			)
		).length;
	/** 触发的预算是在上限处用完的（前面那一处映射用完的），不是别的原因。 */
	const exhausted = () => {
		expect(budgets).toHaveLength(1);
		expect(budgets[0]?.exhausted).toBe(true);
		expect(budgets[0]?.used).toBe(budgets[0]?.limit);
	};

	/** 整个库里含这段文字的地方：`表.列`。 */
	const plaintextIn = async (text: string) => {
		const columns = await queryRows(
			rig.cp.database.url,
			`select table_name, column_name from information_schema.columns
			where table_schema = 'public' and data_type in ('text', 'jsonb', 'json', 'character varying', 'ARRAY')`,
		);
		const found: string[] = [];
		for (const { table_name, column_name } of columns) {
			const rows = await queryRows(
				rig.cp.database.url,
				`select count(*)::int as n from "${table_name}" where "${column_name}"::text like $1`,
				[`%${text}%`],
			);
			if (Number(rows[0]?.n) > 0) found.push(`${table_name}.${column_name}`);
		}
		return found;
	};
	/** 这次运行的所有任务日志（接口和落盘的文件）、控制面日志和运行视图里有没有这段文字。 */
	const visibleTexts = async (runId: string) => {
		const run = await rig.api.run(runId);
		const texts = [JSON.stringify(run), serverLog];
		const tasks = await queryRows(rig.cp.database.url, "select id from tasks where run_id = $1", [
			runId,
		]);
		for (const { id } of tasks) {
			texts.push(JSON.stringify(await rig.api.getJson(`/tasks/${id}/logs`)));
			texts.push(
				await readFile(join(rig.cp.dataDir, "logs", runId, `${id}.jsonl`), "utf8").catch(() => ""),
			);
		}
		return texts;
	};

	describe("没勾选的 Agent", () => {
		const doc = () => document({ package: "pickers", node: "use" });

		it("同一个场景、同样的参数：预算没有用完时触发就被拦下（403，不能批准）", async () => {
			await start(false);
			const id = await scenario(doc());
			const { sessionId, token } = await session();
			const res = await trigger(id, token, HIDDEN);
			const text = await res.clone().text();
			expect(res.status, text).toBe(403);
			expect(text).toContain("agent_not_granted");
			expect(text).not.toContain(HIDDEN);
			expect(await operationsOf(sessionId)).toBe(0);
			expect(budgets[0]?.exhausted).toBe(false);
		}, 60_000);

		it("触发的预算用完之后，取自 secret 参数的 Agent 查不出来：触发照常结束，派发时按快照拒绝，那台 Agent 什么都收不到", async () => {
			await start(true);
			const id = await scenario(doc());
			const { sessionId, token } = await session();
			const res = await trigger(id, token, HIDDEN);
			const text = await res.clone().text();
			expect(res.status, text).toBe(201);
			const runId = (JSON.parse(text) as { id: string }).id;
			exhausted();
			expect(text).not.toContain(HIDDEN);

			await eventually(async () => {
				const sub = chainOf(await rig.api.run(runId), "sub2");
				expect(sub.nodes.find((n) => n.node_id === "use")?.status).toBe("failed");
			}, 30_000);
			const use = chainOf(await rig.api.run(runId), "sub2").nodes.find((n) => n.node_id === "use");
			expect(use?.error?.kind).toBe("config_error");
			expect(use?.error?.message).toContain("不在触发时会话的勾选里");
			expect(use?.attempts.map((a) => a.status)).toEqual(["failed"]);

			// 没勾选的那台 Agent：没有收到任何派发；失败的任务没有租约、没有令牌。
			await hidden.expectNoAssign();
			const [task] = await taskRows(rig.cp.database.url, runId, "use");
			expect(task?.status).toBe("failed");
			expect(
				await queryRows(
					rig.cp.database.url,
					"select 1 from tasks where id = $1 and lease_expires_at is not null",
					[task?.id],
				),
			).toHaveLength(0);
			expect(
				await queryRows(rig.cp.database.url, "select 1 from api_tokens where task_id = $1", [
					task?.id,
				]),
			).toHaveLength(0);
			// 失败的任务记下的输入（供排查）里，取自 secret 参数的值是打过码的。
			expect(task?.inputs).toEqual({ target: "******" });

			expect(await operationsOf(sessionId)).toBe(0);
			for (const visible of await visibleTexts(runId)) expect(visible).not.toContain(HIDDEN);
			// 整个库里只有 Agent 自己的登记（名字和连接凭据）有这个名字；运行、任务、日志、待批准的操作里都没有。
			expect((await plaintextIn(HIDDEN)).sort()).toEqual([
				"agent_credentials.agent_name",
				"agents.name",
			]);
		}, 90_000);
	});

	describe("没勾选的飞书机器人", () => {
		const doc = () => document({ package: "alerts", node: "use" });
		const WEBHOOK = "tok-hidden-8c1d";
		/** 派给 GRANTED 的任务里等到节点 use 的那个（先到的普通节点直接让它成功）。 */
		const useTask = async (): Promise<AssignedTask> => {
			for (;;) {
				const task = await granted.nextAssign({ timeoutMs: 30_000 });
				if (task.nodeId === "use") return task;
				await granted.succeed(task);
			}
		};
		const notify = (task: AssignedTask) =>
			granted.send({
				case: "notification",
				value: {
					taskId: task.taskId,
					attempt: task.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: HIDDEN,
						text: "来自节点",
					}),
				},
			});
		const logLines = async (taskId: string) =>
			(await rig.api.getJson<{ lines: { level: string; text: string }[] }>(`/tasks/${taskId}/logs`))
				.lines;

		beforeEach(() => start(true));

		it("机器人已登记、会话没勾选：触发的有效性检查跳过，节点照常派发，发送时不入队，任务日志写明原因", async () => {
			await rig.api.createFeishuBot(HIDDEN, feishu.webhookUrl(WEBHOOK));
			const id = await scenario(doc());
			const { token } = await session();
			const res = await trigger(id, token, HIDDEN);
			expect(res.status, await res.clone().text()).toBe(201);
			const runId = ((await res.json()) as { id: string }).id;
			exhausted();

			const task = await useTask();
			notify(task);
			await eventually(async () => {
				expect((await logLines(task.taskId)).some((l) => l.level === "warn")).toBe(true);
			});
			const warn = (await logLines(task.taskId)).find((l) => l.level === "warn");
			expect(warn?.text).toContain("不在会话的勾选里");
			await granted.succeed(task);
			await eventually(async () => {
				expect((await rig.api.run(runId)).status).toBe("success");
			});

			// 没有入队、没有发出去；任务没有因为通知失败。
			expect(
				await queryRows(rig.cp.database.url, "select 1 from feishu_messages where run_id = $1", [
					runId,
				]),
			).toHaveLength(0);
			expect(feishu.requests).toEqual([]);
			for (const visible of await visibleTexts(runId)) expect(visible).not.toContain(HIDDEN);
		}, 90_000);

		it("机器人没有登记：同样跳过检查、照常派发，发送时不入队，任务日志写明原因", async () => {
			const id = await scenario(doc());
			const { token } = await session();
			const res = await trigger(id, token, HIDDEN);
			expect(res.status, await res.clone().text()).toBe(201);
			const runId = ((await res.json()) as { id: string }).id;
			exhausted();

			const task = await useTask();
			notify(task);
			await eventually(async () => {
				expect((await logLines(task.taskId)).some((l) => l.level === "warn")).toBe(true);
			});
			const warn = (await logLines(task.taskId)).find((l) => l.level === "warn");
			expect(warn?.text).toContain("还没有登记或已被删除");
			await granted.succeed(task);
			await eventually(async () => {
				expect((await rig.api.run(runId)).status).toBe("success");
			});
			expect(
				await queryRows(rig.cp.database.url, "select 1 from feishu_messages where run_id = $1", [
					runId,
				]),
			).toHaveLength(0);
			expect(feishu.requests).toEqual([]);
			for (const visible of await visibleTexts(runId)) expect(visible).not.toContain(HIDDEN);
		}, 90_000);
	});
});
