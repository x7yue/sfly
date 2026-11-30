// 会话的勾选和场景归属（#495 第 1 部分）：建会话时勾选、发起人改勾选、会话视图里的勾选；会话令牌改场景只限它建的和勾选了的，
// 删除和归档只限它建的；场景视图里「谁正在改」；场景列表按会话筛选。
// 真实控制面、真实 PostgreSQL、进程内的假助手服务（建会话要把第一轮交给它）；会话令牌直接写库造（签发在会话的写接口里，不在这里）。
import { createClient } from "@sfly/client";
import {
	grantLimitMessage,
	type OrchestrationHeadView,
	type OrchestrationView,
	type PendingOperationAccepted,
	SESSION_GRANTS_MAX,
	type SessionView,
} from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GRANTS_CREATOR_ONLY_MESSAGE } from "../src/http/session-routes.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import { publishPackage } from "./support/package-archive.js";
import { sealedWebhook } from "./support/sealed-webhook.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const JSON_HEADERS = { "content-type": "application/json" };
const WORKBENCH = "workbench-grants";

const document = () => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", required: true }] },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "${{ params.host }}" },
		},
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
});

interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

describe("会话的勾选和场景归属", () => {
	let cp: TestControlPlane;
	let assistant: FakeAssistant;
	let workbench: FakeAgent;
	let accounts: TestAccounts;
	let db: pg.Client;
	let editor: string;
	let editorToken: string;
	let admin: string;
	let adminToken: string;
	/** 默认项目和 alpha 项目里各一个场景、一台 Agent、一个机器人。 */
	let mine: { scenario: string; agent: string; bot: string };
	let alpha: { scenario: string; agent: string; bot: string };

	beforeAll(async () => {
		assistant = await FakeAssistant.start();
		cp = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: WORKBENCH,
			assistantReconnectMs: { min: 20, max: 100 },
		});
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7001, publicAddress: "10.0.0.5" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await accounts.project("alpha");
		editor = await accounts.user("grants_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		editorToken = await accounts.personalToken(editor);
		// 项目管理员（不是平台管理员）：不是发起人，改不了别人的勾选。
		admin = await accounts.user("grants_admin", { displayName: "管理员" });
		await accounts.member("default", admin, "project_admin");
		adminToken = await accounts.personalToken(admin);
		const seed = async (project: string, tag: string) => {
			const scenario = await scenarioIn(project, `场景${tag}`);
			const agent = `agent-${tag}`;
			const bot = `bot-${tag}`;
			await db.query(
				`insert into agents (name, project_id, info, status, registered_at, last_seen_at)
				values ($1, $2, '{}'::jsonb, 'offline', now(), now())`,
				[agent, project],
			);
			await db.query(
				`insert into feishu_bots (name, project_id, webhook_sealed, created_at) values ($1, $2, $3, now())`,
				[
					bot,
					project,
					await sealedWebhook(
						cp.dataDir,
						project,
						bot,
						"https://open.feishu.cn/open-apis/bot/v2/hook/x",
					),
				],
			);
			return { scenario, agent, bot };
		};
		mine = await seed("default", "mine");
		alpha = await seed("alpha", "alpha");
	}, 60_000);

	afterAll(async () => {
		await workbench?.disconnect();
		await db?.end();
		await accounts?.close();
		await cp?.close();
		await assistant?.close();
	});

	beforeEach(async () => {
		await cp.current.sessionService.idle();
		await db.query("delete from sessions");
		assistant.prompts.length = 0;
	});

	const send = (
		method: string,
		path: string,
		credential: Record<string, string>,
		body?: unknown,
		extra: Record<string, string> = {},
	) =>
		cp.fetch(path, {
			method,
			headers: { ...(body === undefined ? {} : JSON_HEADERS), ...credential, ...extra },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	/** 平台管理员（测试控制面默认的用户）在 `project` 里建一个场景并保存第 1 版。 */
	async function scenarioIn(project: string, name: string): Promise<string> {
		const created = await json<{ id: string }>(
			await cp.fetch(`/projects/${project}/orchestrations`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ name }),
			}),
			201,
		);
		await json(
			await cp.fetch(`/orchestrations/${created.id}/versions`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ document: document(), base_version: 0 }),
			}),
			201,
		);
		return created.id;
	}
	const grants = (scenarios: string[] = [], agents: string[] = [], bots: string[] = []) => ({
		scenarios,
		agents,
		feishu_bots: bots,
	});
	const scenarioName = async (id: string) =>
		(await db.query<{ name: string }>("select name from orchestrations where id = $1", [id]))
			.rows[0]?.name;
	/** 编辑者建一个会话（不经接口，没有勾选）和它的会话令牌。 */
	const sessionWithToken = async (title = "改巡检节点") => {
		const sessionId = await accounts.session(editor, "default", { title });
		const token = await accounts.sessionTokenIn(sessionId, editor, "default", {
			name: `会话：${title}`,
			scopes: ["read", "run", "edit", "session_build"],
		});
		return { sessionId, token };
	};
	const putGrants = (sessionId: string, body: unknown, credential = bearer(editorToken)) =>
		send("PUT", `/sessions/${sessionId}/grants`, credential, body);
	const endSession = (sessionId: string) =>
		db.query("update sessions set status = 'ended', queued_at = null where id = $1", [sessionId]);

	describe("建会话时勾选", () => {
		it("勾选和建会话一起写下：响应和会话视图里都有（场景带名字），同一类里重复的只算一次", async () => {
			const view = await json<SessionView>(
				await send("POST", "/projects/default/sessions", bearer(editorToken), {
					text: "改一下巡检",
					grants: {
						scenarios: [mine.scenario, mine.scenario],
						agents: [mine.agent],
						feishu_bots: [mine.bot, mine.bot],
					},
				}),
				201,
			);
			const expected = {
				scenarios: [{ id: mine.scenario, name: await scenarioName(mine.scenario) }],
				agents: [mine.agent],
				feishu_bots: [mine.bot],
			};
			expect(view.grants).toEqual(expected);
			const detail = await json<SessionView>(
				await send("GET", `/sessions/${view.id}`, bearer(editorToken)),
				200,
			);
			expect(detail.grants).toEqual(expected);
		});

		it("不写勾选、只写一部分：没写的类是空的", async () => {
			const none = await json<SessionView>(
				await send("POST", "/projects/default/sessions", bearer(editorToken), { text: "一" }),
				201,
			);
			expect(none.grants).toEqual(grants());
			const some = await json<SessionView>(
				await send("POST", "/projects/default/sessions", bearer(editorToken), {
					text: "二",
					grants: { agents: [mine.agent] },
				}),
				201,
			);
			expect(some.grants).toEqual(grants([], [mine.agent]));
		});

		it("勾别的项目的场景、Agent、机器人（或不存在的）：404，按类列出找不到的，什么都不建", async () => {
			const missing = crypto.randomUUID();
			for (const body of [
				grants([alpha.scenario]),
				grants([missing]),
				grants([], [alpha.agent]),
				grants([], [], [alpha.bot]),
			]) {
				const res = await send("POST", "/projects/default/sessions", bearer(editorToken), {
					text: "越界",
					grants: { ...body, agents: [mine.agent, ...body.agents] },
				});
				const error = await json<ErrorBody>(res, 404);
				expect(error.error.code).toBe("not_found");
				// 只列找不到的，勾得到的（本项目的 Agent）不在里面。
				expect(error.error.details).toEqual(body);
			}
			expect((await db.query("select count(*)::int as n from sessions")).rows[0]).toEqual({ n: 0 });
			expect(assistant.prompts).toEqual([]);
		});

		it("勾 Agent、机器人要「运行」：令牌没有「运行」的 403（只勾场景可以）；什么都不建", async () => {
			const noRun = await accounts.personalToken(editor, { scopes: ["read", "edit"] });
			for (const body of [grants([], [mine.agent]), grants([], [], [mine.bot])]) {
				const error = await json<ErrorBody>(
					await send("POST", "/projects/default/sessions", bearer(noRun), {
						text: "越权",
						grants: body,
					}),
					403,
				);
				expect(error.error.message).toContain("「运行」");
			}
			expect((await db.query("select count(*)::int as n from sessions")).rows[0]).toEqual({ n: 0 });
			await json(
				await send("POST", "/projects/default/sessions", bearer(noRun), {
					text: "只勾场景",
					grants: grants([mine.scenario]),
				}),
				201,
			);
		});
	});

	describe("改勾选（PUT /sessions/:id/grants）", () => {
		it("发起人整份替换：原来的没了，响应是会话；空数组即清空", async () => {
			const { sessionId } = await sessionWithToken();
			const first = await json<SessionView>(
				await putGrants(sessionId, grants([mine.scenario], [mine.agent], [mine.bot])),
				200,
			);
			expect(first.id).toBe(sessionId);
			expect(first.grants.agents).toEqual([mine.agent]);
			const second = await json<SessionView>(
				await putGrants(sessionId, grants([], [], [mine.bot])),
				200,
			);
			expect(second.grants).toEqual(grants([], [], [mine.bot]));
			const cleared = await json<SessionView>(await putGrants(sessionId, grants()), 200);
			expect(cleared.grants).toEqual(grants());
		});

		it("不是发起人：403（项目管理员、平台管理员也不行），说明写要收回请停止或结束会话；勾选不变", async () => {
			const { sessionId } = await sessionWithToken();
			await json(await putGrants(sessionId, grants([mine.scenario])), 200);
			const platformAdmin = await cp.users.token("tester");
			for (const credential of [bearer(adminToken), bearer(platformAdmin)]) {
				const error = await json<ErrorBody>(
					await putGrants(sessionId, grants([], [mine.agent]), credential),
					403,
				);
				expect(error.error.message).toBe(GRANTS_CREATOR_ONLY_MESSAGE);
			}
			const { rows } = await db.query(
				"select orchestration_id from session_scenarios where session_id = $1",
				[sessionId],
			);
			expect(rows).toEqual([{ orchestration_id: mine.scenario }]);
			expect((await db.query("select count(*)::int as n from session_agents")).rows[0]).toEqual({
				n: 0,
			});
		});

		it("会话已结束：409 session_ended，勾选就是结束那一刻的样子", async () => {
			const { sessionId } = await sessionWithToken();
			await json(await putGrants(sessionId, grants([mine.scenario])), 200);
			await endSession(sessionId);
			const error = await json<ErrorBody>(await putGrants(sessionId, grants()), 409);
			expect(error.error.code).toBe("session_ended");
			const detail = await json<SessionView>(
				await send("GET", `/sessions/${sessionId}`, bearer(editorToken)),
				200,
			);
			expect(detail.grants.scenarios.map((s) => s.id)).toEqual([mine.scenario]);
		});

		it("勾别的项目的东西：404，什么都不改；缺「运行」：403", async () => {
			const { sessionId } = await sessionWithToken();
			await json(await putGrants(sessionId, grants([mine.scenario])), 200);
			const error = await json<ErrorBody>(
				await putGrants(sessionId, grants([alpha.scenario], [alpha.agent], [alpha.bot])),
				404,
			);
			expect(error.error.details).toEqual(grants([alpha.scenario], [alpha.agent], [alpha.bot]));
			const noRun = await accounts.personalToken(editor, { scopes: ["read", "edit"] });
			await json(await putGrants(sessionId, grants([], [mine.agent]), bearer(noRun)), 403);
			const { rows } = await db.query(
				"select orchestration_id from session_scenarios where session_id = $1",
				[sessionId],
			);
			expect(rows).toEqual([{ orchestration_id: mine.scenario }]);
		});

		it("三类都要给：少一类 400", async () => {
			const { sessionId } = await sessionWithToken();
			await json(await putGrants(sessionId, { scenarios: [], agents: [] }), 400);
		});

		it("会话令牌不能改勾选（对会话只有读）", async () => {
			const { sessionId, token } = await sessionWithToken();
			await json(await putGrants(sessionId, grants([mine.scenario]), bearer(token)), 403);
		});

		it("删掉机器人、Agent：勾选跟着没", async () => {
			const { sessionId } = await sessionWithToken();
			await db.query(
				`insert into agents (name, project_id, info, status, registered_at, last_seen_at)
				values ('agent-gone', 'default', '{}'::jsonb, 'offline', now(), now())`,
			);
			await db.query(
				`insert into feishu_bots (name, project_id, webhook_sealed, created_at) values ('bot-gone', 'default', $1, now())`,
				[
					await sealedWebhook(
						cp.dataDir,
						"default",
						"bot-gone",
						"https://open.feishu.cn/open-apis/bot/v2/hook/y",
					),
				],
			);
			await json(await putGrants(sessionId, grants([], ["agent-gone"], ["bot-gone"])), 200);
			await db.query("delete from agents where name = 'agent-gone'");
			await db.query("delete from feishu_bots where name = 'bot-gone'");
			const detail = await json<SessionView>(
				await send("GET", `/sessions/${sessionId}`, bearer(editorToken)),
				200,
			);
			expect(detail.grants).toEqual(grants());
		});
	});

	describe("单项增减（POST /sessions/:id/grants/add、/remove，一项在请求体里）", () => {
		const item = (
			action: "add" | "remove",
			sessionId: string,
			kind: string,
			value: string,
			credential = bearer(editorToken),
		) => send("POST", `/sessions/${sessionId}/grants/${action}`, credential, { kind, item: value });
		const stored = async (sessionId: string) =>
			(
				await json<SessionView>(
					await send("GET", `/sessions/${sessionId}`, bearer(editorToken)),
					200,
				)
			).grants;

		it("别处刚撤掉的不会被加回来：甲去掉 A，乙没刷新就勾上 B，最后只有 B", async () => {
			const { sessionId } = await sessionWithToken();
			await json(await putGrants(sessionId, grants([], [mine.agent])), 200);
			// 乙的页面还显示着 A；甲把 A 去掉了。
			await json(await item("remove", sessionId, "agents", mine.agent), 200);
			// 乙勾上机器人：只改这一项，A 不会被乙旧的清单加回来。
			const after = await json<SessionView>(
				await item("add", sessionId, "feishu_bots", mine.bot),
				200,
			);
			expect(after.grants).toEqual(grants([], [], [mine.bot]));
			expect(await stored(sessionId)).toEqual(grants([], [], [mine.bot]));
		});

		it("各改各的：同时勾上两项，两项都在；三类都能增减；已经是那样的照样成功（幂等）", async () => {
			const { sessionId } = await sessionWithToken();
			await Promise.all([
				json(await item("add", sessionId, "scenarios", mine.scenario), 200),
				json(await item("add", sessionId, "agents", mine.agent), 200),
			]);
			expect(await stored(sessionId)).toEqual({
				scenarios: [{ id: mine.scenario, name: "场景mine" }],
				agents: [mine.agent],
				feishu_bots: [],
			});
			const again = await json<SessionView>(
				await item("add", sessionId, "agents", mine.agent),
				200,
			);
			expect(again.grants.agents).toEqual([mine.agent]);
			await json(await item("remove", sessionId, "scenarios", mine.scenario), 200);
			await json(await item("remove", sessionId, "scenarios", mine.scenario), 200);
			// 从来没勾过的、不存在的名字：去掉照样成功（撤销总是做得成）。
			await json(await item("remove", sessionId, "feishu_bots", "no-such-bot"), 200);
			expect(await stored(sessionId)).toEqual(grants([], [mine.agent]));
		});

		it("检查没有放松：不是发起人 403、缺范围 403、别的项目的 404、已结束 409、会话令牌 403、类别不对 400", async () => {
			const { sessionId, token } = await sessionWithToken();
			const notCreator = await json<ErrorBody>(
				await item("add", sessionId, "agents", mine.agent, bearer(adminToken)),
				403,
			);
			expect(notCreator.error.message).toBe(GRANTS_CREATOR_ONLY_MESSAGE);
			await json(await item("remove", sessionId, "agents", mine.agent, bearer(adminToken)), 403);
			// 勾 Agent、机器人要「运行」，勾场景要「编辑」。
			const noRun = await accounts.personalToken(editor, { scopes: ["read", "edit"] });
			await json(await item("add", sessionId, "agents", mine.agent, bearer(noRun)), 403);
			await json(await item("add", sessionId, "feishu_bots", mine.bot, bearer(noRun)), 403);
			const noEdit = await accounts.personalToken(editor, { scopes: ["read", "run"] });
			await json(await item("add", sessionId, "scenarios", mine.scenario, bearer(noEdit)), 403);
			// 别的项目的（和不存在的一样）：404，details 只列这一项。
			const foreign = await json<ErrorBody>(
				await item("add", sessionId, "agents", alpha.agent),
				404,
			);
			expect(foreign.error.details).toEqual(grants([], [alpha.agent]));
			await json(await item("add", sessionId, "scenarios", alpha.scenario), 404);
			// 会话令牌不能改自己的勾选。
			await json(await item("add", sessionId, "agents", mine.agent, bearer(token)), 403);
			await json(await item("add", sessionId, "nodes", "x"), 400);
			await json(await item("add", sessionId, "agents", ""), 400);
			expect(await stored(sessionId)).toEqual(grants());
			// 已结束：409，增减都不行。
			await json(await item("add", sessionId, "agents", mine.agent), 200);
			await endSession(sessionId);
			const ended = await json<ErrorBody>(
				await item("remove", sessionId, "agents", mine.agent),
				409,
			);
			expect(ended.error.code).toBe("session_ended");
			await json(await item("add", sessionId, "feishu_bots", mine.bot), 409);
			expect(await stored(sessionId)).toEqual(grants([], [mine.agent]));
		});

		it("上限和整份替换同一个：这一类已经 200 项时再加新的一项 400 grant_limit；已勾上的照样幂等成功，去掉照样成功", async () => {
			const { sessionId } = await sessionWithToken();
			const names = Array.from({ length: SESSION_GRANTS_MAX + 1 }, (_, i) => `limit-agent-${i}`);
			await db.query(
				`insert into agents (name, project_id, info, status, registered_at, last_seen_at)
				select n, 'default', '{}'::jsonb, 'offline', now(), now() from unnest($1::text[]) n`,
				[names],
			);
			try {
				const full = names.slice(0, SESSION_GRANTS_MAX);
				await json(await putGrants(sessionId, grants([], full)), 200);
				const over = await json<ErrorBody>(
					await item("add", sessionId, "agents", names[SESSION_GRANTS_MAX] as string),
					400,
				);
				expect(over.error.code).toBe("grant_limit");
				expect(over.error.message).toBe(grantLimitMessage("agents"));
				// 整份替换超限时的说明是同一句。
				const whole = await json<ErrorBody>(await putGrants(sessionId, grants([], names)), 400);
				expect(JSON.stringify(whole)).toContain(grantLimitMessage("agents"));
				// 已经勾上的：幂等成功；去掉一项之后又能加新的。
				await json(await item("add", sessionId, "agents", full[0] as string), 200);
				await json(await item("remove", sessionId, "agents", full[0] as string), 200);
				await json(
					await item("add", sessionId, "agents", names[SESSION_GRANTS_MAX] as string),
					200,
				);
				expect((await stored(sessionId)).agents).toHaveLength(SESSION_GRANTS_MAX);
			} finally {
				await db.query("delete from agents where name like 'limit-agent-%'");
			}
		});

		it("场景的一项和整份替换同一份校验：不是 UUID 的增减都是 400，不打到数据库", async () => {
			const { sessionId } = await sessionWithToken();
			for (const action of ["add", "remove"] as const) {
				const res = await item(action, sessionId, "scenarios", "not-a-uuid");
				const body = await json<ErrorBody>(res, 400);
				expect(body.error.code, action).toBe("invalid_request");
			}
			// 格式对、不存在的场景：去掉照样成功（撤销总是做得成）。
			await json(
				await item("remove", sessionId, "scenarios", "00000000-0000-4000-8000-00000000abcd"),
				200,
			);
		});

		it("名字是 . 或 .. 的机器人：经官方 API 客户端真实发请求，勾上、去掉都做得成（一项在请求体里，不在路径里）", async () => {
			const { sessionId } = await sessionWithToken();
			for (const name of [".", ".."]) {
				await db.query(
					`insert into feishu_bots (name, project_id, webhook_url, created_at)
					values ($1, 'default', 'https://open.feishu.cn/open-apis/bot/v2/hook/z', now())`,
					[name],
				);
			}
			try {
				const client = createClient({ baseUrl: cp.httpUrl, token: editorToken });
				for (const name of [".", ".."]) {
					const added = await client.sessions.grantAdd({
						params: { id: sessionId },
						body: { kind: "feishu_bots", item: name },
					});
					expect(added.grants.feishu_bots).toContain(name);
				}
				for (const name of [".", ".."]) {
					await client.sessions.grantRemove({
						params: { id: sessionId },
						body: { kind: "feishu_bots", item: name },
					});
				}
				expect((await stored(sessionId)).feishu_bots).toEqual([]);
			} finally {
				await db.query("delete from feishu_bots where name in ('.', '..')");
			}
		});

		it("会话不存在：404", async () => {
			await json(
				await item("add", "00000000-0000-4000-8000-000000000999", "agents", mine.agent),
				404,
			);
		});
	});

	describe("会话令牌改场景：只限它建的和勾选了的", () => {
		const save = (token: string, id: string, base: number) =>
			send("POST", `/orchestrations/${id}/versions`, bearer(token), {
				document: document(),
				base_version: base,
			});

		it("没勾选、不是它建的：保存、改设置不执行，变成待批准的操作（202，#496），说明写去会话页勾选；勾选之后能改；个人令牌不受限制", async () => {
			const { sessionId, token } = await sessionWithToken();
			const id = await scenarioIn("default", "没勾选的场景");
			const pending = await json<PendingOperationAccepted>(await save(token, id, 1), 202);
			expect(pending.pending_operation).toMatchObject({ kind: "scenario", status: "pending" });
			expect(pending.pending_operation.reason).toContain("请在会话页勾选这个场景");
			await json(
				await send("PATCH", `/orchestrations/${id}`, bearer(token), { description: "改" }),
				202,
			);
			// 都没有执行：场景还没有版本、说明没变。
			const head = await db.query(
				"select head_version, description from orchestrations where id = $1",
				[id],
			);
			expect(head.rows).toEqual([{ head_version: 1, description: "" }]);
			await json(await putGrants(sessionId, grants([id])), 200);
			await json(await save(token, id, 1), 201);
			await json(
				await send("PATCH", `/orchestrations/${id}`, bearer(token), { description: "改" }),
				200,
			);
			// 别的会话勾选了它不算。
			const other = await sessionWithToken("别的会话");
			await json(await save(other.token, id, 2), 202);
			await json(await save(editorToken, id, 2), 201);
		});

		it("复制出来的副本属于会话：能改、能归档；归档勾选了的（不是它建的）、没勾选的场景都 403", async () => {
			const { sessionId, token } = await sessionWithToken();
			const source = await scenarioIn("default", "源场景");
			const copy = await json<OrchestrationView>(
				await send("POST", `/orchestrations/${source}/copy`, bearer(token), {
					name: "源场景-联调",
				}),
				201,
			);
			const owner = await db.query("select session_id from orchestrations where id = $1", [
				copy.id,
			]);
			expect(owner.rows).toEqual([{ session_id: sessionId }]);
			await json(await save(token, copy.id, 1), 201);
			await json(await send("POST", `/orchestrations/${source}/archive`, bearer(token)), 403);
			await json(await putGrants(sessionId, grants([source])), 200);
			const granted = await json<ErrorBody>(
				await send("POST", `/orchestrations/${source}/archive`, bearer(token)),
				403,
			);
			expect(granted.error.message).toContain("只能删除或归档这个会话自己建的场景");
			const archived = await json<OrchestrationView>(
				await send("POST", `/orchestrations/${copy.id}/archive`, bearer(token)),
				200,
			);
			expect(archived.archived_at).not.toBeNull();
			// 恢复归档不是删除：自己建的照样能恢复。
			await json(await send("POST", `/orchestrations/${copy.id}/unarchive`, bearer(token)), 200);
		});

		it("会话令牌新建的场景属于会话：能改、能归档", async () => {
			const { sessionId, token } = await sessionWithToken();
			const created = await json<OrchestrationView>(
				await send("POST", "/projects/default/orchestrations", bearer(token), { name: "新场景" }),
				201,
			);
			const owner = await db.query("select session_id from orchestrations where id = $1", [
				created.id,
			]);
			expect(owner.rows).toEqual([{ session_id: sessionId }]);
			await json(await save(token, created.id, 0), 201);
			await json(await send("POST", `/orchestrations/${created.id}/archive`, bearer(token)), 200);
		});

		it("运行预设：没勾选的场景上建、改变成待批准的操作（202，#496），删 403（删除不能批准）；自己建的副本上可以", async () => {
			const { token } = await sessionWithToken();
			const source = await scenarioIn("default", "带预设的场景");
			const preset = await json<{ id: string }>(
				await send("POST", `/orchestrations/${source}/presets`, bearer(editorToken), {
					name: "测试环境",
					params: [{ name: "host", value: "a" }],
				}),
				201,
			);
			await json(
				await send("POST", `/orchestrations/${source}/presets`, bearer(token), {
					name: "另一个",
					params: [{ name: "host", value: "b" }],
				}),
				202,
			);
			await json(
				await send("PATCH", `/orchestrations/${source}/presets/${preset.id}`, bearer(token), {
					description: "改",
				}),
				202,
			);
			await json(
				await send("DELETE", `/orchestrations/${source}/presets/${preset.id}`, bearer(token)),
				403,
			);
			// 副本带着复制过来的预设：是会话自己建的，建、改、删都可以。
			const copy = await json<OrchestrationView>(
				await send("POST", `/orchestrations/${source}/copy`, bearer(token), { name: "副本" }),
				201,
			);
			const presets = await json<{ presets: { id: string }[] }>(
				await send("GET", `/orchestrations/${copy.id}/presets`, bearer(token)),
				200,
			);
			const copied = presets.presets[0]?.id as string;
			await json(
				await send("POST", `/orchestrations/${copy.id}/presets`, bearer(token), {
					name: "另一个",
					params: [{ name: "host", value: "b" }],
				}),
				201,
			);
			await json(
				await send("PATCH", `/orchestrations/${copy.id}/presets/${copied}`, bearer(token), {
					description: "改",
				}),
				200,
			);
			const removed = await send(
				"DELETE",
				`/orchestrations/${copy.id}/presets/${copied}`,
				bearer(token),
			);
			expect(removed.status, await removed.clone().text()).toBeLessThan(300);
		});
	});

	describe("谁正在改这个场景（editing_sessions）", () => {
		const view = async (id: string, extra: Record<string, string> = {}) =>
			json<OrchestrationView>(
				await send("GET", `/orchestrations/${id}`, bearer(editorToken), undefined, extra),
				200,
			);

		it("勾选了它、建了它的没结束的会话在名单里（最近活动在前）；会话结束之后不在；请求头影响不了名单", async () => {
			const id = await scenarioIn("default", "被改的场景");
			expect((await view(id)).editing_sessions).toEqual([]);
			const first = await sessionWithToken("第一个会话");
			const second = await sessionWithToken("第二个会话");
			await json(await putGrants(first.sessionId, grants([id])), 200);
			await json(await putGrants(second.sessionId, grants([id])), 200);
			await db.query("update sessions set last_activity_at = now() where id = $1", [
				second.sessionId,
			]);
			expect((await view(id)).editing_sessions).toEqual([
				{ id: second.sessionId, title: "第二个会话" },
				{ id: first.sessionId, title: "第一个会话" },
			]);
			// 请求头里自带的会话引用不被采信。
			const third = await sessionWithToken("第三个会话");
			expect(
				(await view(id, { "x-sfly-session": third.sessionId, "x-sfly-client": "agent/pi" }))
					.editing_sessions,
			).toHaveLength(2);
			await endSession(second.sessionId);
			expect((await view(id)).editing_sessions).toEqual([
				{ id: first.sessionId, title: "第一个会话" },
			]);
			// 会话自己建的副本：建它的会话在名单里（不用勾选）。
			const copy = await json<OrchestrationView>(
				await send("POST", `/orchestrations/${id}/copy`, bearer(third.token), { name: "副本" }),
				201,
			);
			expect(copy.editing_sessions).toEqual([{ id: third.sessionId, title: "第三个会话" }]);
		});

		it("最新版本经会话保存：head 视图带 session；人保存的没有", async () => {
			const { sessionId, token } = await sessionWithToken("保存的会话");
			const id = await scenarioIn("default", "看 head 的场景");
			expect(
				(
					await json<OrchestrationHeadView>(
						await send("GET", `/orchestrations/${id}/head`, bearer(editorToken)),
						200,
					)
				).session,
			).toBeUndefined();
			await json(await putGrants(sessionId, grants([id])), 200);
			await json(
				await send("POST", `/orchestrations/${id}/versions`, bearer(token), {
					document: document(),
					base_version: 1,
				}),
				201,
			);
			const head = await json<OrchestrationHeadView>(
				await send("GET", `/orchestrations/${id}/head`, bearer(editorToken)),
				200,
			);
			expect(head.session).toEqual({ id: sessionId, title: "保存的会话" });
		});
	});

	describe("场景列表按会话筛选", () => {
		it("session_id 只列这个会话建的场景；别的会话没建过的是空的；不是 UUID 的 400", async () => {
			const { sessionId, token } = await sessionWithToken();
			const source = await scenarioIn("default", "筛选的源");
			const copy = await json<{ id: string }>(
				await send("POST", `/orchestrations/${source}/copy`, bearer(token), { name: "会话的副本" }),
				201,
			);
			const list = async (query: string) =>
				json<{ orchestrations: { id: string }[] }>(
					await send("GET", `/projects/default/orchestrations?${query}`, bearer(editorToken)),
					200,
				);
			expect((await list(`session_id=${sessionId}`)).orchestrations.map((o) => o.id)).toEqual([
				copy.id,
			]);
			const other = await sessionWithToken("别的");
			expect((await list(`session_id=${other.sessionId}`)).orchestrations).toEqual([]);
			await json(
				await send("GET", "/projects/default/orchestrations?session_id=x", bearer(editorToken)),
				400,
			);
		});
	});
});
