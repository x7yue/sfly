// #503 验收第 1、2、3 条：设一个特殊的密钥值，经预设、场景版本的默认值引用、触发请求引用它跑完运行（节点把它写进日志、进度、动作、
// 输出和错误）；再放一个飞书机器人（Webhook 地址也是特殊值）、一个迁移过的历史运行（参数是第三个特殊值），另一个项目里放一个密钥。
// - 第 1 条：每个项目列密钥只列出自己的，看不到另一个项目的名字；
// - 第 2 条：契约里每个只读的 GET 接口、每个非 GET 的只读接口（NON_GET_READS）、每个 SSE 接口（按路由清单生成，`support/read-sweep.ts`），
//   对四个运行（默认值、预设、请求引用、历史运行）各定位一遍，用每一种凭据各读一遍：响应里（包括拒绝的响应）都没有这几个值；
//   平台管理员读到了真实内容（掩码），流里等到了节点写的内容；
// - 第 3 条：对整个库（每张表的每一行；bytea 列按字节）和数据目录里的日志文件做一次全文搜索，找不到这几个值。
// 值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SECRET_MASK } from "@sfly/schema";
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
import {
	contractStreams,
	type SweepIds,
	sweepNonGetReads,
	sweepReads,
	sweepStreams,
} from "./support/read-sweep.js";
import { maskedOutputEvents, SESSION_MASKED_OUTPUT } from "./support/sessions.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 项目密钥的值。 */
const VALUE = "fake-acceptance-secret-4f2b9d";
/** 飞书机器人 Webhook 地址里的 token。 */
const HOOK = "fake-acceptance-hook-71c3a8";
/** 历史运行（#505 之前的样子）的 secret 参数的值。 */
const LEGACY = "fake-acceptance-legacy-a90e55";
/** 另一个项目（beta）里的密钥的值。 */
const BETA = "fake-acceptance-beta-6d18c0";
const RAW = [VALUE, HOOK, LEGACY, BETA];
/** 旧式 Agent 共享令牌（`SFLY_AGENT_TOKEN`）：带它的 HTTP 请求和不带凭据的一样处理。 */
const SHARED = "fake-acceptance-shared-agent-token";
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

describe("#503 验收：另一个项目看不到密钥名；任何接口、任何凭据都读不到原值；库里和日志文件里没有原值", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let feishu: FakeFeishu;
	let accounts: TestAccounts;
	/** 四个运行各一组路径参数：默认值引用、预设引用、请求引用触发的，和迁移过的历史运行。 */
	let idSets: Array<[string, SweepIds]>;
	/** 非 GET 的只读接口的请求体（检查场景文档、检查局部编辑），按场景。 */
	const bodies = new Map<string, Record<string, unknown>>();
	/** 每一种凭据的请求头；`undefined` 是测试控制面默认的凭据（平台管理员的个人令牌）。 */
	let credentials: Array<[string, Record<string, string> | undefined]>;
	let ownerToken: Record<string, string>;
	let betaOwnerToken: Record<string, string>;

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
		cp = await startTestControlPlane({ agentToken: SHARED });
		api = new ApiClient(cp);
		accounts = new TestAccounts(cp.database.url);
		feishu = await startFakeFeishu();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", token: SHARED },
			{ clock: cp.clock },
		);
		await api.setSecret("db-password", VALUE);
		await api.createFeishuBot("ops", feishu.webhookUrl(HOOK));

		// 场景版本的默认值引用、预设引用、触发请求引用：三种都跑一遍。
		const id = await api.orchestrationWith(scenario("db-password"));
		const preset = await createPresetOk(api, id, {
			name: "预设",
			params: [{ name: "token", secret_ref: "db-password" }],
		});
		const byDefault = await runToEnd(() => api.triggerOk(id), VALUE);
		const byPreset = await runToEnd(async () => {
			const res = await api.post(`/orchestrations/${id}/runs`, { preset: preset.id });
			expect(res.status, await res.clone().text()).toBe(201);
			return ((await res.json()) as { id: string }).id;
		}, VALUE);
		const byRef = await runToEnd(async () => {
			const res = await api.post(`/orchestrations/${id}/runs`, {
				secret_refs: { token: "db-password" },
			});
			expect(res.status, await res.clone().text()).toBe(201);
			return ((await res.json()) as { id: string }).id;
		}, VALUE);

		// 历史运行：#505 之前的样子（参数、输出里是原值），跑完之后由后台迁移改成写入时打码。
		const legacy = new LegacyRunsApi(cp);
		const old = await legacy.orchestrationWith(scenario(), "历史场景");
		const history = await runToEnd(() => legacy.triggerOk(old, { token: LEGACY }), LEGACY);
		await cp.current.historyRuns.sweep();

		const admin = await accounts.user("acceptance_admin", { admin: true });
		const owner = await accounts.user("acceptance_owner");
		await accounts.member("default", owner, "project_admin");
		const reader = await accounts.user("acceptance_reader");
		await accounts.member("default", reader, "read_only");
		const editor = await accounts.user("acceptance_editor");
		await accounts.member("default", editor, "editor");
		const sessionId = await accounts.session(editor, "default");
		// 会话里一条带 secret 值的业务内容（助手读回运行的输出，已经是掩码）：会话的流和会话的读要读到它。
		for (const body of maskedOutputEvents()) await cp.current.sessions.append(sessionId, body);
		// 这个会话的一条待批准的操作（#496），已经批准、执行完：会话令牌改没勾选的场景的说明，平台管理员批准。遍历读到它的成功响应。
		const sessionToken = await accounts.sessionTokenIn(sessionId, editor, "default");
		const pending = await cp.fetch(`/orchestrations/${id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
			body: JSON.stringify({ description: "会话改的说明" }),
		});
		expect(pending.status, await pending.clone().text()).toBe(202);
		const operation = ((await pending.json()) as { pending_operation: { id: string } })
			.pending_operation.id;
		const approved = await api.post(`/sessions/${sessionId}/operations/${operation}/approve`, {});
		expect(approved.status, await approved.clone().text()).toBe(200);
		const set = (scenarioId: string, run: { runId: string; taskId: string }): SweepIds => ({
			scenario: scenarioId,
			run: run.runId,
			task: run.taskId,
			session: sessionId,
			preset: preset.id,
			operation,
		});
		idSets = [
			["默认值引用的运行", set(id, byDefault)],
			["预设引用的运行", set(id, byPreset)],
			["请求引用的运行", set(id, byRef)],
			["迁移过的历史运行", set(old, history)],
		];
		for (const scenarioId of [id, old]) {
			const head = await api.getJson<{ number: number; document: unknown }>(
				`/orchestrations/${scenarioId}/head`,
			);
			bodies.set(scenarioId, {
				"POST /orchestrations/:id/check": { document: head.document, base_version: head.number },
				"POST /orchestrations/:id/edits/check": {
					base_version: head.number,
					operations: [{ op: "set", node: "a", field: "timeout", value: 30 }],
				},
			});
		}

		// 另一个项目 beta：它的项目管理员只是 beta 的成员；beta 里有自己的密钥。
		await accounts.project("beta");
		const betaOwner = await accounts.user("acceptance_beta_owner");
		await accounts.member("beta", betaOwner, "project_admin");
		await api.setSecret("beta-only", BETA, "beta");
		betaOwnerToken = bearer(await accounts.personalToken(betaOwner));
		ownerToken = bearer(await accounts.personalToken(owner));

		credentials = [
			["平台管理员的个人令牌", undefined],
			["平台管理员的登录", loginCookie(await accounts.login(admin))],
			["项目管理员的个人令牌", ownerToken],
			["项目令牌", bearer(await accounts.projectToken("default"))],
			["另一个项目的项目管理员的个人令牌", betaOwnerToken],
			["只读成员的个人令牌", bearer(await accounts.personalToken(reader))],
			["会话令牌", bearer(sessionToken)],
			["任务凭据", bearer(await accounts.taskCredential("default", byDefault.taskId))],
			["Agent 凭据", bearer(await accounts.agentCredential("default", "agent-a"))],
			["Agent 共享令牌", bearer(SHARED)],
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

	it("第 1 条：列密钥只列出这个项目的，看不到另一个项目的名字；另一个项目的成员列不了这个项目的", async () => {
		const names = async (project: string, headers?: Record<string, string>) => {
			const res = await cp.fetch(`/projects/${project}/secrets`, headers ? { headers } : undefined);
			expect(res.status, await res.clone().text()).toBe(200);
			return ((await res.json()) as { secrets: Array<{ name: string }> }).secrets.map(
				(s) => s.name,
			);
		};
		// 平台管理员两个项目都能列：各列各的。
		expect(await names("default")).toEqual(["db-password"]);
		expect(await names("beta")).toEqual(["beta-only"]);
		// 各自的项目管理员：只列得到自己的项目，列另一个项目是 404。
		expect(await names("beta", betaOwnerToken)).toEqual(["beta-only"]);
		expect(await names("default", ownerToken)).toEqual(["db-password"]);
		expect((await cp.fetch("/projects/default/secrets", { headers: betaOwnerToken })).status).toBe(
			404,
		);
		expect((await cp.fetch("/projects/beta/secrets", { headers: ownerToken })).status).toBe(404);
	});

	it("第 2 条：契约里每个只读接口（GET、非 GET、SSE），对四个运行各一遍，用每一种凭据各读一遍，响应里都没有原值", async () => {
		// 每条流等到它自己的业务内容才检查：日志的行、动作的名称、运行视图里打码的参数、会话里助手读回的输出。新加的流没有标记时
		// `sweepStreams` 报错，在这里补上。
		const streams = (path: string) =>
			path.endsWith("/logs/events")
				? "token is ******"
				: path.endsWith("/actions/events")
					? "login ******"
					: /^\/runs\/[^/]+\/events$/.test(path)
						? SECRET_MASK
						: path.startsWith("/sessions/")
							? SESSION_MASKED_OUTPUT
							: "";
		for (const [label, ids] of idSets) {
			const counts: Record<string, number> = {};
			/** 平台管理员读到的：接口 → 状态码和全文（下面检查真的读到了内容）。 */
			const seen = new Map<string, { status: number; text: string }>();
			for (const [who, headers] of credentials) {
				// 没有凭据时 cp.fetch 会自己带上默认的凭据：显式写一个不认识的 Cookie 头盖住它。
				const sent = headers && Object.keys(headers).length === 0 ? { cookie: "none=1" } : headers;
				const check = (what: string, text: string, status: number) => {
					noRaw(`${label} ${who}`)(what, text);
					if (headers === undefined) seen.set(what, { status, text });
				};
				counts[who] = await sweepReads(cp, ids, check, sent);
				counts[who] += await sweepNonGetReads(cp, ids, bodies.get(ids.scenario) ?? {}, check, sent);
				const opened = await sweepStreams(cp, ids, check, { headers: sent, waitFor: streams });
				// 平台管理员每条流都连得上（等到了这条流自己的内容）：契约里有几条就连上几条。
				if (headers === undefined) {
					expect(opened, `${label} 平台管理员连上的流`).toBe(contractStreams().length);
				}
			}
			// 大部分接口平台管理员读得到（读不到的是路径随便填的）；只读成员也读得到运行、日志、动作这些。
			expect(counts["平台管理员的个人令牌"], label).toBeGreaterThan(20);
			expect(counts["平台管理员的登录"], label).toBeGreaterThan(20);
			expect(counts["只读成员的个人令牌"], label).toBeGreaterThan(10);
			// 真的读到了内容：这个运行的运行视图、任务的输入输出、日志、动作，会话的读，都是 200，原值的位置是掩码；两个检查接口都是 200。
			// 证明读到了内容的只有这几个 GET（和上面每条流）；别的 GET 读到的可能是路径随便填的 404 或空列表，只证明了没有原值。
			for (const [what, marker] of [
				[`GET /runs/${ids.run}`, SECRET_MASK],
				[`GET /tasks/${ids.task}/io`, SECRET_MASK],
				[`GET /tasks/${ids.task}/logs`, "token is ******"],
				[`GET /tasks/${ids.task}/actions`, "login ******"],
				[`GET /sessions/${ids.session}`, SESSION_MASKED_OUTPUT],
				// 待批准的操作（#496）：读到的是真实的、已经执行完的那一条。
				[`GET /sessions/${ids.session}/operations/${ids.operation}`, '"status":"succeeded"'],
				[`GET /sessions/${ids.session}/operations`, ids.operation ?? ""],
				[`POST /orchestrations/${ids.scenario}/check`, '"warnings"'],
				[`POST /orchestrations/${ids.scenario}/edits/check`, '"warnings"'],
			] as const) {
				const got = seen.get(what);
				expect(got?.status, `${label} ${what}：${got?.text}`).toBe(200);
				expect(got?.text, `${label} ${what}`).toContain(marker);
			}
		}
	}, 600_000);

	it("第 3 条：对整个库（bytea 列按字节）和数据目录里的日志文件做一次全文搜索，找不到原值", async () => {
		const sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
		const parts: string[] = [];
		const bytes: Buffer[] = [];
		try {
			const tables = (
				await sql.query<{ name: string }>(
					"select tablename as name from pg_tables where schemaname = 'public'",
				)
			).rows;
			expect(tables.length).toBeGreaterThan(30);
			for (const { name } of tables) {
				// 整行转成文字（jsonb、数组都在里面）。
				const rows = (await sql.query<{ row: string }>(`select t::text as row from "${name}" t`))
					.rows;
				parts.push(...rows.map((r) => r.row));
				// bytea 列在整行的文字里是十六进制，按原样的字节另外搜：明文的字节存进 bytea 列，文字里搜不到。
				for (const row of (await sql.query(`select * from "${name}"`)).rows) {
					for (const value of Object.values(row)) if (Buffer.isBuffer(value)) bytes.push(value);
				}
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
		// 搜了 bytea 列：项目密钥（两个项目各一个）和飞书机器人的 Webhook 地址都是密文。
		expect(bytes.length).toBeGreaterThanOrEqual(3);
		for (const raw of RAW) {
			const needle = Buffer.from(raw, "utf8");
			expect(
				bytes.some((b) => b.includes(needle)),
				`bytea 列里有 ${raw} 的字节`,
			).toBe(false);
		}
	});
});
