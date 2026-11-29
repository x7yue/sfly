// #503 验收第 2、3 条：设一个特殊的密钥值，经预设、场景版本的默认值引用、触发请求引用它跑完运行（节点把它写进日志、进度、动作、
// 输出和错误）；再放一个飞书机器人（Webhook 地址也是特殊值）和一个迁移过的历史运行（参数是第三个特殊值）。
// - 第 2 条：契约里每个只读的 GET 接口和每个 SSE 接口（按路由清单生成，`support/read-sweep.ts`），用每一种凭据各读一遍，
//   响应里都没有这几个值；
// - 第 3 条：对整个库（每张表的每一行）和数据目录里的日志文件做一次全文搜索，找不到这几个值。
// 值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { LegacyRunsApi } from "./support/legacy-run.js";
import { publishPackage } from "./support/package-archive.js";
import { createPresetOk } from "./support/presets.js";
import { type SweepIds, sweepReads, sweepStreams } from "./support/read-sweep.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 项目密钥的值。 */
const VALUE = "fake-acceptance-secret-4f2b9d";
/** 飞书机器人 Webhook 地址里的 token。 */
const HOOK = "fake-acceptance-hook-71c3a8";
/** 历史运行（#505 之前的样子）的 secret 参数的值。 */
const LEGACY = "fake-acceptance-legacy-a90e55";
const RAW = [VALUE, HOOK, LEGACY];
const T0 = Date.UTC(2026, 0, 1);

/** 入口参数 token 是 secret，默认值引用项目密钥 `ref`（不给就没有默认值）；节点 a 原样拿到它。 */
const scenario = (ref?: string) => ({
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "token", type: "string", secret: true, ...(ref ? { secret_ref: ref } : {}) },
			],
		},
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "${{ params.token }}" },
		},
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

describe("#503 验收：任何接口、任何凭据都读不到原值；库里和日志文件里没有原值", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let feishu: FakeFeishu;
	let accounts: TestAccounts;
	let ids: SweepIds;
	/** 每一种凭据的请求头；`undefined` 是测试控制面默认的凭据（平台管理员的个人令牌）。 */
	let credentials: Array<[string, Record<string, string> | undefined]>;

	/** 跑完一个运行：节点拿到 `expected`，把它写进日志、进度、动作、输出。返回运行和任务 ID。 */
	async function runToEnd(start: () => Promise<string>, expected: string) {
		const runId = await start();
		const task = await agent.nextAssign();
		expect(task.inputs).toEqual({ v: expected });
		agent.logs(task, [[1, `token is ${expected}`]]);
		agent.progress(task, 1, 2, `using ${expected}`);
		agent.actions(task, [
			agent.actionStart(1, `login ${expected}`, T0 + 1_000, { fields: { token: expected } }),
			agent.actionEnd(1, "failed", T0 + 2_000, { reason: `rejected ${expected}` }),
		]);
		await eventually(async () => {
			const page = await api.getJson<{ lines: unknown[] }>(`/tasks/${task.taskId}/logs`);
			expect(page.lines).toHaveLength(1);
		});
		await agent.succeed(task, { v: expected });
		await eventually(async () => expect((await api.run(runId)).ended_at).not.toBeNull());
		return { runId, taskId: task.taskId };
	}

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		accounts = new TestAccounts(cp.database.url);
		feishu = await startFakeFeishu();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
		await api.setSecret("db-password", VALUE);
		await api.createFeishuBot("ops", feishu.webhookUrl(HOOK));

		// 场景版本的默认值引用、预设引用、触发请求引用：三种都跑一遍。
		const id = await api.orchestrationWith(scenario("db-password"));
		const preset = await createPresetOk(api, id, {
			name: "预设",
			params: [{ name: "token", secret_ref: "db-password" }],
		});
		const byDefault = await runToEnd(() => api.triggerOk(id), VALUE);
		await runToEnd(async () => {
			const res = await api.post(`/orchestrations/${id}/runs`, { preset: preset.id });
			expect(res.status, await res.clone().text()).toBe(201);
			return ((await res.json()) as { id: string }).id;
		}, VALUE);
		await runToEnd(async () => {
			const res = await api.post(`/orchestrations/${id}/runs`, {
				secret_refs: { token: "db-password" },
			});
			expect(res.status, await res.clone().text()).toBe(201);
			return ((await res.json()) as { id: string }).id;
		}, VALUE);

		// 历史运行：#505 之前的样子（参数、输出里是原值），跑完之后由后台迁移改成写入时打码。
		const legacy = new LegacyRunsApi(cp);
		const old = await legacy.orchestrationWith(scenario(), "历史场景");
		await runToEnd(() => legacy.triggerOk(old, { token: LEGACY }), LEGACY);
		await cp.current.historyRuns.sweep();

		const admin = await accounts.user("acceptance_admin", { admin: true });
		const owner = await accounts.user("acceptance_owner");
		await accounts.member("default", owner, "project_admin");
		const reader = await accounts.user("acceptance_reader");
		await accounts.member("default", reader, "read_only");
		const editor = await accounts.user("acceptance_editor");
		await accounts.member("default", editor, "editor");
		const sessionId = await accounts.session(editor, "default");
		ids = {
			scenario: id,
			run: byDefault.runId,
			task: byDefault.taskId,
			session: sessionId,
			preset: preset.id,
		};
		credentials = [
			["平台管理员的个人令牌", undefined],
			["平台管理员的登录", loginCookie(await accounts.login(admin))],
			["项目管理员的个人令牌", bearer(await accounts.personalToken(owner))],
			["只读成员的个人令牌", bearer(await accounts.personalToken(reader))],
			["会话令牌", bearer(await accounts.sessionTokenIn(sessionId, editor, "default"))],
			["任务凭据", bearer(await accounts.taskCredential("default", byDefault.taskId))],
			["Agent 凭据", bearer(await accounts.agentCredential("default", "agent-a"))],
			["没有凭据", {}],
		];
	}, 120_000);
	afterAll(async () => {
		await agent?.disconnect();
		await accounts?.close();
		await feishu?.close();
		await cp?.close();
	});

	const noRaw = (who: string) => (what: string, text: string) => {
		for (const raw of RAW) expect(text, `${who} ${what}：不能出现 ${raw}`).not.toContain(raw);
	};

	it("第 2 条：契约里每个只读的 GET 接口和 SSE 接口，用每一种凭据各读一遍，响应里都没有原值", async () => {
		const counts: Record<string, number> = {};
		for (const [who, headers] of credentials) {
			// 没有凭据时 cp.fetch 会自己带上默认的凭据：显式写一个不认识的 Cookie 头盖住它。
			const sent = headers && Object.keys(headers).length === 0 ? { cookie: "none=1" } : headers;
			counts[who] = await sweepReads(cp, ids, noRaw(who), sent);
			await sweepStreams(cp, ids, noRaw(who), { headers: sent });
		}
		// 大部分接口平台管理员读得到（读不到的是路径随便填的）；只读成员也读得到运行、日志、动作这些。
		expect(counts["平台管理员的个人令牌"]).toBeGreaterThan(20);
		expect(counts["平台管理员的登录"]).toBeGreaterThan(20);
		expect(counts["只读成员的个人令牌"]).toBeGreaterThan(10);
	}, 120_000);

	it("第 3 条：对整个库和数据目录里的日志文件做一次全文搜索，找不到原值", async () => {
		const sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
		const parts: string[] = [];
		try {
			const tables = (
				await sql.query<{ name: string }>(
					"select tablename as name from pg_tables where schemaname = 'public'",
				)
			).rows;
			expect(tables.length).toBeGreaterThan(30);
			for (const { name } of tables) {
				// 整行转成文字（jsonb、数组、bytea 的十六进制都在里面）。
				const rows = (await sql.query<{ row: string }>(`select t::text as row from "${name}" t`))
					.rows;
				parts.push(...rows.map((r) => r.row));
			}
		} finally {
			await sql.end();
		}
		const logs = join(cp.dataDir, "logs");
		let files = 0;
		for (const run of await readdir(logs)) {
			for (const file of await readdir(join(logs, run))) {
				parts.push(await readFile(join(logs, run, file), "utf8"));
				files += 1;
			}
		}
		// 四个运行都写了日志：搜的不是空目录。
		expect(files).toBe(4);
		const text = parts.join("\n");
		// 搜得到别的东西：密钥的名字、机器人的名字都在库里（证明真的搜了这些表）。
		expect(text).toContain("db-password");
		expect(text).toContain("历史场景");
		for (const raw of RAW) expect(text, `库里或日志文件里有 ${raw}`).not.toContain(raw);
	});
});
