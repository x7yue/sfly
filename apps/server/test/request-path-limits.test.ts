// 写请求遇到别的写没有做完的时候：以明确的结果结束，不会一直等下去（#1185）。
// 每一种写各被另一个连接占着的数据一挡：这一次请求回 503 `server_busy`、带 `Retry-After`、没有生效；放开之后同一个请求成功。
// 测试里用覆盖口把等的时间调短。数据库是真的，另开的连接模拟「别的写还没做完」。
import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rotatePeerKey } from "../src/agents/peer-tickets.js";
import { ArtifactStore } from "../src/artifacts/artifact-store.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { configureWriteLockTimeout } from "../src/db/write-waits.js";
import { publicPackageLockKey } from "../src/packages/package-repository.js";
import { isLockTimeout } from "../src/sessions/session-rows.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { nodePackageArchive, publishInit, publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 请求遇到别的写没有做完时的 503 里的话（已经公开）。 */
const BUSY_MESSAGE = "这一次请求等锁超时（有别的写没有做完），没有生效，请稍后重试";
const LIMIT_MS = 300;
/** 响应回来的时间允许的余量：只要不是一直等下去。 */
const SLACK_MS = 3_000;

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};
/** 入口节点声明了一个参数（运行预设固定它）。 */
const PARAM_DOCUMENT = {
	...DOCUMENT,
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", default: "a" }] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
};

describe("写请求遇到别的写没有做完：明确结束", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let api: ApiClient;
	let db: pg.Client;
	let locker: pg.Client;

	beforeAll(async () => {
		cp = await startTestControlPlane({ sessionWriteLockTimeoutMs: LIMIT_MS });
		accounts = new TestAccounts(cp.database.url);
		api = new ApiClient(cp);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	}, 60_000);
	afterAll(async () => {
		await db?.end();
		await accounts?.close();
		await cp?.close();
	});
	beforeEach(async () => {
		locker = new pg.Client({ connectionString: cp.database.url });
		await locker.connect();
	});
	afterEach(async () => {
		await locker.query("rollback").catch(() => undefined);
		await locker.end();
	});

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T | undefined> =>
		(await db.query(sql, params)).rows[0] as T | undefined;
	const scenario = (document: unknown = DOCUMENT) =>
		api.orchestrationWith(document, `场景${randomBytes(3).toString("hex")}`);
	const head = async (id: string) =>
		(await one<{ n: number }>("select head_version as n from orchestrations where id = $1", [id]))
			?.n;

	interface Case {
		name: string;
		/** 准备：返回发请求、占着数据、看有没有生效、放开后的期望状态。 */
		setup: () => Promise<{
			request: () => Promise<Response>;
			hold: () => Promise<void>;
			untouched: () => Promise<void>;
			status: number;
		}>;
	}

	const orchestrationRow = (id: string) => async () => {
		await locker.query("select id from orchestrations where id = $1 for update", [id]);
	};

	const cases: Case[] = [
		{
			name: "场景保存（普通用户）",
			setup: async () => {
				const id = await scenario();
				const base = (await head(id)) ?? 0;
				return {
					request: () =>
						api.post(`/orchestrations/${id}/versions`, { base_version: base, document: DOCUMENT }),
					hold: orchestrationRow(id),
					untouched: async () => expect(await head(id)).toBe(base),
					status: 201,
				};
			},
		},
		{
			name: "场景改设置",
			setup: async () => {
				const id = await scenario();
				return {
					request: () => api.patch(`/orchestrations/${id}`, { description: "改过的说明" }),
					hold: orchestrationRow(id),
					untouched: async () =>
						expect(await one("select description from orchestrations where id = $1", [id])).toEqual(
							{ description: "" },
						),
					status: 200,
				};
			},
		},
		{
			name: "场景归档",
			setup: async () => {
				const id = await scenario();
				return {
					request: () => api.postEmpty(`/orchestrations/${id}/archive`),
					hold: orchestrationRow(id),
					untouched: async () =>
						expect(await one("select archived_at from orchestrations where id = $1", [id])).toEqual(
							{ archived_at: null },
						),
					status: 200,
				};
			},
		},
		{
			name: "运行预设保存",
			setup: async () => {
				const id = await scenario(PARAM_DOCUMENT);
				return {
					request: () =>
						api.post(`/orchestrations/${id}/presets`, {
							name: "预设甲",
							params: [{ name: "host", value: "b" }],
						}),
					hold: orchestrationRow(id),
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from run_presets where orchestration_id = $1", [
								id,
							]),
						).toEqual({ n: 0 }),
					status: 201,
				};
			},
		},
		{
			name: "运行预设复制",
			setup: async () => {
				const id = await scenario(PARAM_DOCUMENT);
				const created = await api.post(`/orchestrations/${id}/presets`, {
					name: "预设乙",
					params: [{ name: "host", value: "b" }],
				});
				expect(created.status, await created.clone().text()).toBe(201);
				const presetId = ((await created.json()) as { id: string }).id;
				return {
					request: () =>
						api.post(`/orchestrations/${id}/presets/${presetId}/copy`, { name: "预设乙的副本" }),
					hold: orchestrationRow(id),
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from run_presets where orchestration_id = $1", [
								id,
							]),
						).toEqual({ n: 1 }),
					status: 201,
				};
			},
		},
		{
			name: "项目密钥删除",
			setup: async () => {
				const name = `key_${randomBytes(3).toString("hex")}`;
				await api.setSecret(name, "v");
				return {
					request: () => api.delete(`/projects/default/secrets/${name}`),
					hold: async () => {
						await locker.query(
							"select id from project_secrets where project_id = 'default' and name = $1 for share",
							[name],
						);
					},
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from project_secrets where name = $1", [name]),
						).toEqual({ n: 1 }),
					status: 204,
				};
			},
		},
		{
			name: "我的开发 Agent 注册",
			setup: async () => {
				const host = `h${randomBytes(3).toString("hex")}`;
				const user = await one<{ login_name: string }>(
					"select login_name from users where display_name = 'tester'",
				);
				const name = `dev-${user?.login_name}-${host}`;
				return {
					request: () => api.post("/projects/default/dev-agents", { host }),
					hold: async () => {
						await locker.query("select pg_advisory_xact_lock(hashtext($1))", [
							`dev-agent:default/${name}`,
						]);
					},
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from agent_credentials where agent_name = $1", [
								name,
							]),
						).toEqual({ n: 0 }),
					status: 201,
				};
			},
		},
		{
			name: "个人令牌签发",
			setup: async () => {
				const user = await one<{ id: string }>(
					"select id from users where display_name = 'tester'",
				);
				const name = `令牌${randomBytes(3).toString("hex")}`;
				// 令牌不能签发令牌：用登录的 Cookie 签发。
				const cookie = loginCookie(await accounts.login(user?.id ?? ""));
				return {
					request: () =>
						cp.fetch("/account/tokens", {
							method: "POST",
							headers: { "content-type": "application/json", ...cookie },
							body: JSON.stringify({ name }),
						}),
					hold: async () => {
						await locker.query("select pg_advisory_xact_lock(hashtext($1))", [
							`token:personal:${user?.id}`,
						]);
					},
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from api_tokens where name = $1", [name]),
						).toEqual({ n: 0 }),
					status: 201,
				};
			},
		},
		{
			name: "项目成员改角色",
			setup: async () => {
				const member = await accounts.user("member1");
				await accounts.member("default", member, "read_only");
				const login = (
					await one<{ login_name: string }>("select login_name from users where id = $1", [member])
				)?.login_name;
				return {
					request: () => api.put(`/projects/default/members/${login}`, { role: "editor" }),
					hold: async () => {
						await locker.query("select id from projects where id = 'default' for update");
					},
					untouched: async () =>
						expect(
							await one(
								"select role from project_members where project_id = 'default' and user_id = $1",
								[member],
							),
						).toEqual({ role: "read_only" }),
					status: 200,
				};
			},
		},
		{
			name: "项目改显示名",
			setup: async () => {
				const before = await one<{ display_name: string }>(
					"select display_name from projects where id = 'default'",
				);
				return {
					request: () => api.patch("/projects/default", { display_name: "改过的名字" }),
					hold: async () => {
						await locker.query("select id from projects where id = 'default' for update");
					},
					untouched: async () =>
						expect(await one("select display_name from projects where id = 'default'")).toEqual(
							before,
						),
					status: 200,
				};
			},
		},
		{
			name: "会话改「联调时可以使用项目密钥」",
			setup: async () => {
				const owner = await accounts.user("editor1", { displayName: "小编" });
				await accounts.member("default", owner, "editor");
				const sessionId = await accounts.session(owner, "default", { title: "联调" });
				return {
					request: () => api.patch(`/sessions/${sessionId}`, { use_project_secrets: true }),
					hold: async () => {
						await locker.query("select id from sessions where id = $1 for update", [sessionId]);
					},
					untouched: async () =>
						expect(
							await one("select use_project_secrets as v from sessions where id = $1", [sessionId]),
						).toEqual({ v: false }),
					status: 200,
				};
			},
		},
		{
			name: "节点包发布",
			setup: async () => {
				const name = `pkg-${randomBytes(3).toString("hex")}`;
				const archive = nodePackageArchive(name, "1.0.0", { echo: ["v"] });
				return {
					request: () => cp.fetch("/projects/default/packages", publishInit(archive)),
					hold: async () => {
						await locker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
							publicPackageLockKey(name),
						]);
					},
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from node_packages where name = $1", [name]),
						).toEqual({ n: 0 }),
					status: 201,
				};
			},
		},
		{
			name: "待批准的操作：提交",
			setup: async () => {
				const { sessionId, token, scenarioId } = await pendingFixture();
				return {
					request: () =>
						cp.fetch(`/orchestrations/${scenarioId}/versions`, {
							method: "POST",
							headers: { "content-type": "application/json", ...token },
							body: JSON.stringify({ base_version: 1, document: DOCUMENT }),
						}),
					hold: async () => {
						await locker.query("select id from sessions where id = $1 for update", [sessionId]);
					},
					untouched: async () =>
						expect(
							await one("select count(*)::int as n from pending_operations where session_id = $1", [
								sessionId,
							]),
						).toEqual({ n: 0 }),
					status: 202,
				};
			},
		},
		{
			name: "待批准的操作：拒绝",
			setup: async () => {
				const { sessionId, token, scenarioId } = await pendingFixture();
				const submitted = await cp.fetch(`/orchestrations/${scenarioId}/versions`, {
					method: "POST",
					headers: { "content-type": "application/json", ...token },
					body: JSON.stringify({ base_version: 1, document: DOCUMENT }),
				});
				expect(submitted.status).toBe(202);
				const operation = ((await submitted.json()) as { pending_operation: { id: string } })
					.pending_operation.id;
				return {
					request: () => api.postEmpty(`/sessions/${sessionId}/operations/${operation}/reject`),
					hold: async () => {
						await locker.query("select id from sessions where id = $1 for update", [sessionId]);
					},
					untouched: async () =>
						expect(
							await one("select status from pending_operations where id = $1", [operation]),
						).toEqual({ status: "pending" }),
					status: 200,
				};
			},
		},
	];

	/** 编辑者的会话和会话令牌，和一个没有勾选给这个会话的场景（会话令牌改它会存成待批准的操作）。 */
	async function pendingFixture() {
		const editor = await accounts.user(`ed${randomBytes(3).toString("hex")}`, {
			displayName: "小编",
		});
		await accounts.member("default", editor, "editor");
		const sessionId = await accounts.session(editor, "default", { title: "改巡检节点" });
		const token = bearer(
			await accounts.sessionTokenIn(sessionId, editor, "default", {
				name: "会话：改巡检节点",
				scopes: ["read", "run", "edit", "session_build"],
			}),
		);
		return { sessionId, token, scenarioId: await scenario() };
	}

	it.each(
		cases.map((c) => [c.name, c] as const),
	)("%s：被别的写占着时 503，没有生效，放开后成功", async (_name, c) => {
		const { request, hold, untouched, status } = await c.setup();
		await locker.query("begin");
		await hold();

		const started = Date.now();
		const blocked = await request();
		const elapsed = Date.now() - started;
		expect(blocked.status, await blocked.clone().text()).toBe(503);
		expect(blocked.headers.get("retry-after")).toBe("1");
		const body = (await blocked.json()) as { error: { code: string; message: string } };
		expect(body.error).toEqual({ code: "server_busy", message: BUSY_MESSAGE });
		expect(elapsed, "没有及时结束").toBeLessThan(LIMIT_MS + SLACK_MS);
		await untouched();

		await locker.query("rollback");
		const again = await request();
		expect(again.status, await again.clone().text()).toBe(status);
	});

	it("503 之后服务照常：同时发很多请求，也都能结束", async () => {
		const id = await scenario();
		await locker.query("begin");
		await orchestrationRow(id)();
		const results = await Promise.all(
			Array.from({ length: 14 }, () =>
				api.patch(`/orchestrations/${id}`, { description: "同时改" }).then((res) => res.status),
			),
		);
		expect(results.every((status) => status === 503)).toBe(true);
		await locker.query("rollback");
		expect((await api.patch(`/orchestrations/${id}`, { description: "同时改" })).status).toBe(200);
	});
});

describe("直接调用的两处写：被占着时抛出等不到的错误，放开后成功", () => {
	let cp: TestControlPlane;
	let database: Database;
	let locker: pg.Client;

	beforeAll(async () => {
		cp = await startTestControlPlane({ artifactLimitBytes: 1000, retentionDays: 36_500 });
		database = openDatabase(cp.database.url, () => {});
		configureWriteLockTimeout(database.db, LIMIT_MS);
		locker = new pg.Client({ connectionString: cp.database.url });
		await locker.connect();
	}, 60_000);
	afterAll(async () => {
		await locker?.end();
		await database?.close();
		await cp?.close();
	});
	afterEach(async () => {
		await locker.query("rollback").catch(() => undefined);
	});

	it("对等签名钥匙的轮换", async () => {
		const vault = randomBytes(32);
		const now = new Date("2026-12-01T00:00:00.000Z");
		await locker.query("begin");
		await locker.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
			"sfly:peer_ticket_keys:rotate",
		]);
		const error = await rotatePeerKey(database.db, vault, now, false).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(isLockTimeout(error)).toBe(true);
		await locker.query("rollback");
		await expect(rotatePeerKey(database.db, vault, now, false)).resolves.toBeDefined();
	});

	it("产物上传的最后一步：运行被占着时失败，没有留下文件和记录", async () => {
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 2 });
		try {
			const scenarioId = await api.orchestrationWith(DOCUMENT);
			const runId = await api.triggerOk(scenarioId);
			const { taskId } = await agent.nextAssign();
			const store = new ArtifactStore({
				db: database.db,
				clock: cp.clock,
				dataDir: cp.dataDir,
				limitBytes: 1000,
			});
			const body = () => {
				const stream = new PassThrough();
				stream.end(Buffer.alloc(10, 1));
				return stream;
			};
			await locker.query("begin");
			await locker.query("select id from runs where id = $1 for update", [runId]);
			const error = await store.save(taskId, "late.bin", body()).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(isLockTimeout(error)).toBe(true);
			const rows = await locker.query("select 1 from artifacts where task_id = $1", [taskId]);
			expect(rows.rowCount).toBe(0);
			await locker.query("rollback");
			expect(await store.save(taskId, "late.bin", body())).toMatchObject({ ok: true });
		} finally {
			await agent.disconnect();
		}
	});
});
