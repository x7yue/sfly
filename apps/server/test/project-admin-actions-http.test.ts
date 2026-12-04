// 平台管理员的操作记录（`GET /projects/:project/admin-actions`，#499 D，ADR 0029「用户、项目与角色」）：真实控制面和数据库。
// 项目里的任何人（「读」）都看得到平台管理员在这里的写：他不是成员时的写（改场景、加成员），他是成员、但角色不够、靠平台管理员的权限
// 才通过的写（标出当时的角色）；角色本来就够的写不在这一页。从新到旧分页，游标不对 400；不是成员的人和别的项目的记录看不到。
// 每个属于项目的写接口做成之后都写明做了什么、对哪个对象（#1089、#1114、#1119）；最后一条核对 ADMIN_DONE_BY_ROUTE 和用例对得上。
import { AgentUpdateState } from "@sfly/proto";
import { type AdminActionDone, type AdminActionPage, sessionBuildTag } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_DONE_BY_ROUTE, ADMIN_DONE_OUTSIDE_ROUTES } from "../src/auth/admin-done-routes.js";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { FakeAssistant } from "./support/fake-assistant.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import type { ManualClock } from "./support/manual-clock.js";
import {
	nodePackageArchive,
	packageArchive,
	packageMetadata,
	publishInit,
} from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;
const WORKBENCH = "workbench-admin-actions";

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

/**
 * 各条用例读到的（接口、做了什么的种类）：文件最后一条拿它和 ADMIN_DONE_BY_ROUTE 对照（#1119），表里的每一对都要有用例真的写出来，
 * 写出来的也都要在表里。
 */
const seen = new Set<string>();
const pair = (route: string, kind: string) => `${route} → ${kind}`;

/** 发请求、读「平台管理员的操作」：凭据都由调用方写明。 */
function client(plane: () => TestControlPlane) {
	const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
		const res = await plane().fetch(path, {
			method,
			credentials: "omit",
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		return {
			status: res.status,
			body: text === "" ? undefined : (JSON.parse(text) as unknown),
		};
	};
	const page = async (project: string, headers: Headers, query = "") => {
		const res = await call("GET", `/projects/${project}/admin-actions${query}`, headers);
		const body = res.body as AdminActionPage;
		for (const action of body.actions ?? []) {
			if (action.done !== null) seen.add(pair(action.route, action.done.kind));
		}
		return { status: res.status, body };
	};
	/** 从旧到新的（接口、状态码、做了什么）：状态码是响应发出之后回填的，调用方在 `vi.waitFor` 里读。 */
	const actions = async (project: string, headers: Headers) =>
		(await page(project, headers, "?limit=200")).body.actions
			.map((a) => [a.route, a.status, a.done] as const)
			.reverse();
	return { call, page, actions };
}

/** 一个项目、一位不是它的成员的平台管理员（个人令牌）。 */
async function outsiderAdmin(accounts: TestAccounts, project: string, login: string) {
	await accounts.project(project);
	const id = await accounts.user(login, { admin: true });
	return { id, headers: bearer(await accounts.personalToken(id)) };
}

type Done = AdminActionDone;

/** 入口有一个参数（运行预设要固定它）。 */
const PARAM_DOCUMENT = {
	...DOCUMENT,
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", default: "a" }] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
};

describe("平台管理员的操作记录", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let clock: ManualClock;
	let feishu: FakeFeishu;
	let assistant: FakeAssistant;
	let workbench: FakeAgent;

	const plane = () => cp;
	const { call, page, actions } = client(plane);
	/** 每条记录里测试关心的字段（ID、时间另外看）。 */
	const brief = (p: AdminActionPage) =>
		p.actions.map((a) => [a.route, a.resource_kind, a.resource_id, a.member_role, a.status]);

	beforeAll(async () => {
		feishu = await startFakeFeishu();
		assistant = await FakeAssistant.start();
		cp = await startTestControlPlane({
			assistantUrl: assistant.url,
			assistantSecret: assistant.secret,
			workbenchAgent: WORKBENCH,
			assistantReconnectMs: { min: 20, max: 100 },
		});
		clock = cp.clock as ManualClock;
		workbench = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: WORKBENCH, peer: { port: 7001, publicAddress: "10.0.0.5" } },
			{ clock: cp.clock },
		);
		await assistant.connected();
		accounts = new TestAccounts(cp.database.url);
	}, 60_000);
	afterAll(async () => {
		await workbench?.disconnect();
		await accounts?.close();
		await cp?.close();
		await assistant?.close();
		await feishu?.close();
	});

	it("不是成员时改场景、加成员：项目里的只读成员看得到，从新到旧，带人、令牌、资源和结果；他自己是成员之后角色够的写不记", async () => {
		await accounts.project("alpha");
		const rootId = await accounts.user("root", { admin: true, displayName: "运维甲" });
		const root = bearer(await accounts.personalToken(rootId, { name: "巡检脚本" }));
		const viewerId = await accounts.user("viewer");
		await accounts.member("alpha", viewerId, "read_only");
		const viewer = bearer(await accounts.personalToken(viewerId));
		await accounts.user("newbie");

		const firstAt = clock.now().toISOString();
		const created = await call("POST", "/projects/alpha/orchestrations", root, { name: "巡检" });
		expect(created.status).toBe(201);
		const scenario = (created.body as { id: string }).id;
		clock.advance(1000);
		expect(
			(
				await call("POST", `/orchestrations/${scenario}/versions`, root, {
					base_version: 0,
					document: DOCUMENT,
				})
			).status,
		).toBe(201);
		clock.advance(1000);
		expect(
			(await call("PUT", "/projects/alpha/members/newbie", root, { role: "editor" })).status,
		).toBe(200);
		// 没做成的写也记（这里是 404），靠状态码区分。
		clock.advance(1000);
		expect(
			(await call("PUT", "/projects/alpha/members/nobody", root, { role: "editor" })).status,
		).toBe(404);

		// 状态码是响应发出之后回填的，等一下。
		await vi.waitFor(async () => {
			const res = await page("alpha", viewer);
			expect(res.status).toBe(200);
			expect(brief(res.body)).toEqual([
				["PUT /projects/:project/members/:login_name", "project", "alpha", null, 404],
				["PUT /projects/:project/members/:login_name", "project", "alpha", null, 200],
				["POST /orchestrations/:id/versions", "scenario", scenario, null, 201],
				["POST /projects/:project/orchestrations", "scenario", null, null, 201],
			]);
		});
		const { body } = await page("alpha", viewer);
		expect(body.before).toBeNull();
		expect(body.actions[3]).toMatchObject({
			at: firstAt,
			user: { login_name: "root", display_name: "运维甲" },
			token_name: "巡检脚本",
		});

		// 他成了项目管理员之后，角色本来就够的写不再记。
		await accounts.member("alpha", rootId, "project_admin");
		clock.advance(1000);
		expect(
			(await call("PUT", "/projects/alpha/members/newbie", root, { role: "read_only" })).status,
		).toBe(200);
		expect(brief((await page("alpha", viewer)).body)).toHaveLength(4);
	});

	it("做了什么（#1089）：加成员、改角色、移除成员、建场景、保存版本、建项目时授予第一位项目管理员都写明对象；没做成的没有", async () => {
		await accounts.project("zeta");
		const rootId = await accounts.user("root5", { admin: true });
		const root = bearer(await accounts.personalToken(rootId));
		await accounts.user("zhao");

		const created = await call("POST", "/projects/zeta/orchestrations", root, { name: "日常回归" });
		expect(created.status).toBe(201);
		const scenario = (created.body as { id: string }).id;
		clock.advance(1000);
		expect(
			(
				await call("POST", `/orchestrations/${scenario}/versions`, root, {
					base_version: 0,
					document: DOCUMENT,
				})
			).status,
		).toBe(201);
		for (const role of ["editor", "read_only"]) {
			clock.advance(1000);
			expect((await call("PUT", "/projects/zeta/members/zhao", root, { role })).status).toBe(200);
		}
		clock.advance(1000);
		expect((await call("DELETE", "/projects/zeta/members/zhao", root)).status).toBe(204);
		// 没做成的（404）照旧只有接口和资源；改场景的名称写明改之前、之后的名称（#1119）。
		clock.advance(1000);
		expect(
			(await call("PUT", "/projects/zeta/members/nobody", root, { role: "editor" })).status,
		).toBe(404);
		clock.advance(1000);
		expect(
			(await call("PATCH", `/orchestrations/${scenario}`, root, { name: "日常回归 2" })).status,
		).toBe(200);

		await vi.waitFor(async () => {
			const { body } = await page("zeta", root);
			expect(body.actions.map((a) => [a.status, a.done])).toEqual([
				[
					200,
					{
						kind: "scenario_updated",
						scenario_id: scenario,
						name: "日常回归 2",
						from_name: "日常回归",
						changed: ["name"],
					},
				],
				[404, null],
				[204, { kind: "member_removed", login_name: "zhao", role: "read_only" }],
				[
					200,
					{ kind: "member_role_changed", login_name: "zhao", from: "editor", role: "read_only" },
				],
				[200, { kind: "member_added", login_name: "zhao", role: "editor" }],
				[
					201,
					{ kind: "scenario_version_saved", scenario_id: scenario, name: "日常回归", version: 1 },
				],
				[201, { kind: "scenario_created", scenario_id: scenario, name: "日常回归" }],
			]);
		});

		// 建项目时授予别人第一位项目管理员：两条都写明。
		const qianId = await accounts.user("qian");
		expect(
			(
				await call("POST", "/projects", root, {
					id: "eta",
					display_name: "压测组",
					admin: "qian",
				})
			).status,
		).toBe(201);
		const qian = bearer(await accounts.personalToken(qianId));
		expect((await page("eta", qian)).body.actions.map((a) => a.done)).toEqual(
			expect.arrayContaining([
				{ kind: "project_created", display_name: "压测组" },
				{ kind: "member_added", login_name: "qian", role: "project_admin" },
			]),
		);
	});

	it("做了什么（#1114）：按操作改（edits）、恢复历史版本存出的新版本和保存版本写法一样；改了等于没改的 edits 没存新版本，不写", async () => {
		await accounts.project("theta");
		const rootId = await accounts.user("root6", { admin: true });
		const root = bearer(await accounts.personalToken(rootId));

		const created = await call("POST", "/projects/theta/orchestrations", root, {
			name: "夜间回归",
		});
		expect(created.status).toBe(201);
		const scenario = (created.body as { id: string }).id;
		const edit = (base: number, value: string) =>
			call("POST", `/orchestrations/${scenario}/edits`, root, {
				base_version: base,
				operations: [{ op: "set", node: "a", field: "display_name", value }],
			});
		clock.advance(1000);
		expect(
			(
				await call("POST", `/orchestrations/${scenario}/versions`, root, {
					base_version: 0,
					document: DOCUMENT,
				})
			).status,
		).toBe(201);
		clock.advance(1000);
		expect((await edit(1, "下单")).status).toBe(201); // v2
		clock.advance(1000);
		expect((await edit(2, "下单")).status).toBe(200); // 和 v2 一样：不存新版本
		clock.advance(1000);
		expect(
			(await call("POST", `/orchestrations/${scenario}/versions/1/restore`, root)).status,
		).toBe(201); // v3

		const saved = (version: number) => ({
			kind: "scenario_version_saved",
			scenario_id: scenario,
			name: "夜间回归",
			version,
		});
		await vi.waitFor(async () => {
			const { body } = await page("theta", root);
			expect(body.actions.map((a) => [a.route, a.status, a.done])).toEqual([
				["POST /orchestrations/:id/versions/:number/restore", 201, saved(3)],
				["POST /orchestrations/:id/edits", 200, null],
				["POST /orchestrations/:id/edits", 201, saved(2)],
				["POST /orchestrations/:id/versions", 201, saved(1)],
				[
					"POST /projects/:project/orchestrations",
					201,
					{ kind: "scenario_created", scenario_id: scenario, name: "夜间回归" },
				],
			]);
		});
	});

	it("做了什么（#1119）：场景的设置、复制、归档和恢复，运行预设的建、改、复制、删，发布节点包，触发和取消运行，都写明对象；只记实际变了的，和原来一样的写不算做了什么", async () => {
		const root = (await outsiderAdmin(accounts, "iota", "root7")).headers;
		const published = await plane().fetch("/projects/iota/packages", {
			...publishInit(nodePackageArchive("stub", "1.0.0", { echo: [] })),
			credentials: "omit",
			headers: { "content-type": "application/octet-stream", ...root },
		});
		expect(published.status, await published.clone().text()).toBe(201);
		await registerAgents(cp.database.url, ["agent-a"], "iota");
		// 记录按时间排、时间相同时按 ID：每一步之前把时钟往前拨，顺序就是做的顺序。
		clock.advance(1000);
		clock.advance(1000);
		const created = await call("POST", "/projects/iota/orchestrations", root, { name: "夜间回归" });
		const scenario = (created.body as { id: string }).id;
		const step = async (method: string, path: string, status: number, body?: unknown) => {
			clock.advance(1000);
			const res = await call(method, path, root, body);
			expect(res.status, JSON.stringify(res.body)).toBe(status);
			return res.body as Record<string, unknown>;
		};
		const at = `/orchestrations/${scenario}`;
		await step("POST", `${at}/versions`, 201, { base_version: 0, document: PARAM_DOCUMENT });
		await step("PATCH", at, 200, { name: "夜间回归 2", description: "每晚" });
		// 关注项本来就是空的：只记实际变了的说明。
		await step("PATCH", at, 200, { description: "每晚两点", focus_items: [] });
		// 和原来一样的名称、说明（幂等成功、什么都没改）：只有接口和状态码，没有「做了什么」。
		await step("PATCH", at, 200, { name: "夜间回归 2", description: "每晚两点" });
		const copy = (await step("POST", `${at}/copy`, 201, { name: "夜间回归-副本" })).id as string;
		const preset = (
			await step("POST", `${at}/presets`, 201, {
				name: "压测 A",
				params: [{ name: "host", value: "b" }],
			})
		).id as string;
		await step("PATCH", `${at}/presets/${preset}`, 200, { name: "压测 B" });
		await step("PATCH", `${at}/presets/${preset}`, 200, { description: "只改说明" });
		await step("PATCH", `${at}/presets/${preset}`, 200, {
			name: "压测 B",
			params: [{ name: "host", value: "b" }],
		}); // 和原来一样
		const presetCopy = (await step("POST", `${at}/presets/${preset}/copy`, 201, { name: "压测 C" }))
			.id as string;
		await step("DELETE", `${at}/presets/${presetCopy}`, 204);
		const run = (await step("POST", `${at}/runs`, 201, { params: { host: "c" } })).id as string;
		await step("POST", `/runs/${run}/cancel`, 200);
		await vi.waitFor(async () => {
			const status = (await call("GET", `/runs/${run}`, root)).body as { status: string };
			expect(status.status).toBe("cancelled");
		});
		await step("POST", `${at}/archive`, 200);
		await step("POST", `${at}/archive`, 200); // 已经归档了
		await step("POST", `${at}/unarchive`, 200);
		await step("POST", `${at}/unarchive`, 200); // 没有归档

		const of = { scenario_id: scenario, scenario_name: "夜间回归 2" };
		const expected: [string, number, Done | null][] = [
			[
				"POST /projects/:project/packages",
				201,
				{ kind: "package_published", name: "stub", version: "1.0.0" },
			],
			[
				"POST /projects/:project/orchestrations",
				201,
				{ kind: "scenario_created", scenario_id: scenario, name: "夜间回归" },
			],
			[
				"POST /orchestrations/:id/versions",
				201,
				{ kind: "scenario_version_saved", scenario_id: scenario, name: "夜间回归", version: 1 },
			],
			[
				"PATCH /orchestrations/:id",
				200,
				{
					kind: "scenario_updated",
					scenario_id: scenario,
					name: "夜间回归 2",
					from_name: "夜间回归",
					changed: ["name", "description"],
				},
			],
			[
				"PATCH /orchestrations/:id",
				200,
				{
					kind: "scenario_updated",
					scenario_id: scenario,
					name: "夜间回归 2",
					from_name: null,
					changed: ["description"],
				},
			],
			["PATCH /orchestrations/:id", 200, null],
			[
				"POST /orchestrations/:id/copy",
				201,
				{
					kind: "scenario_copied",
					scenario_id: scenario,
					name: "夜间回归 2",
					copy_id: copy,
					copy_name: "夜间回归-副本",
				},
			],
			["POST /orchestrations/:id/presets", 201, { kind: "preset_created", ...of, name: "压测 A" }],
			[
				"PATCH /orchestrations/:id/presets/:presetId",
				200,
				{ kind: "preset_updated", ...of, name: "压测 B", from_name: "压测 A" },
			],
			[
				"PATCH /orchestrations/:id/presets/:presetId",
				200,
				{ kind: "preset_updated", ...of, name: "压测 B", from_name: null },
			],
			["PATCH /orchestrations/:id/presets/:presetId", 200, null],
			[
				"POST /orchestrations/:id/presets/:presetId/copy",
				201,
				{ kind: "preset_copied", ...of, source_name: "压测 B", name: "压测 C" },
			],
			[
				"DELETE /orchestrations/:id/presets/:presetId",
				204,
				{ kind: "preset_deleted", ...of, name: "压测 C" },
			],
			[
				"POST /orchestrations/:id/runs",
				201,
				{ kind: "run_triggered", ...of, run_id: run, version: 1 },
			],
			["POST /runs/:id/cancel", 200, { kind: "run_cancelled", ...of, run_id: run, forced: false }],
			[
				"POST /orchestrations/:id/archive",
				200,
				{ kind: "scenario_archived", scenario_id: scenario, name: "夜间回归 2" },
			],
			["POST /orchestrations/:id/archive", 200, null],
			[
				"POST /orchestrations/:id/unarchive",
				200,
				{ kind: "scenario_unarchived", scenario_id: scenario, name: "夜间回归 2" },
			],
			["POST /orchestrations/:id/unarchive", 200, null],
		];
		await vi.waitFor(async () => expect(await actions("iota", root)).toEqual(expected));
	});

	it("做了什么（#1119）：改项目的显示名，项目密钥的建、重新设置、删，项目令牌的签发、吊销，飞书机器人的登记、重设地址、测试、删除；和原来一样的写不算做了什么", async () => {
		const { id: rootId, headers: root } = await outsiderAdmin(accounts, "kappa", "root8");
		// 签发项目令牌只认登录（令牌不能签发令牌）。
		const login = loginCookie(await accounts.login(rootId));
		const step = async (
			method: string,
			path: string,
			status: number,
			body?: unknown,
			as = root,
		) => {
			clock.advance(1000);
			const res = await call(method, path, as, body);
			expect(res.status, JSON.stringify(res.body)).toBe(status);
			return res.body as Record<string, unknown>;
		};
		await step("PATCH", "/projects/kappa", 200, { display_name: "甲组" });
		await step("PATCH", "/projects/kappa", 200, { display_name: "乙组" });
		await step("PATCH", "/projects/kappa", 200, { display_name: "乙组" }); // 和原来一样，不算做了什么
		await step("PUT", "/projects/kappa/secrets/DB_PASSWORD", 201, { value: "p1" });
		await step("PUT", "/projects/kappa/secrets/DB_PASSWORD", 200, { value: "p2" });
		await step("DELETE", "/projects/kappa/secrets/DB_PASSWORD", 204);
		const token = (
			await step(
				"POST",
				"/projects/kappa/tokens",
				201,
				{ name: "巡检令牌", scopes: ["read", "run"] },
				login,
			)
		).id as string;
		await step("DELETE", `/projects/kappa/tokens/${token}`, 204, undefined, login);
		await step("DELETE", `/projects/kappa/tokens/${token}`, 204, undefined, login); // 已经吊销了
		await step("POST", "/projects/kappa/feishu-bots", 201, {
			name: "值班群",
			webhook_url: feishu.webhookUrl("a"),
		});
		await step("PATCH", "/projects/kappa/feishu-bots/值班群", 200, {
			webhook_url: feishu.webhookUrl("b"),
		});
		feishu.reply({ status: 200, code: 0 }, { status: 200, code: 19001 });
		await step("POST", "/projects/kappa/feishu-bots/值班群/test", 200);
		await step("POST", "/projects/kappa/feishu-bots/值班群/test", 200);
		await step("DELETE", "/projects/kappa/feishu-bots/值班群", 204);

		await vi.waitFor(async () =>
			expect(await actions("kappa", root)).toEqual([
				[
					"PATCH /projects/:project",
					200,
					{ kind: "project_renamed", from: expect.any(String), display_name: "甲组" },
				],
				[
					"PATCH /projects/:project",
					200,
					{ kind: "project_renamed", from: "甲组", display_name: "乙组" },
				],
				["PATCH /projects/:project", 200, null],
				[
					"PUT /projects/:project/secrets/:name",
					201,
					{ kind: "secret_set", name: "DB_PASSWORD", created: true },
				],
				[
					"PUT /projects/:project/secrets/:name",
					200,
					{ kind: "secret_set", name: "DB_PASSWORD", created: false },
				],
				[
					"DELETE /projects/:project/secrets/:name",
					204,
					{ kind: "secret_deleted", name: "DB_PASSWORD" },
				],
				[
					"POST /projects/:project/tokens",
					201,
					{ kind: "token_issued", name: "巡检令牌", scopes: ["read", "run"] },
				],
				["DELETE /projects/:project/tokens/:id", 204, { kind: "token_revoked", name: "巡检令牌" }],
				["DELETE /projects/:project/tokens/:id", 204, null],
				[
					"POST /projects/:project/feishu-bots",
					201,
					{ kind: "feishu_bot_created", name: "值班群" },
				],
				[
					"PATCH /projects/:project/feishu-bots/:name",
					200,
					{ kind: "feishu_bot_webhook_replaced", name: "值班群" },
				],
				[
					"POST /projects/:project/feishu-bots/:name/test",
					200,
					{ kind: "feishu_bot_tested", name: "值班群", ok: true },
				],
				[
					"POST /projects/:project/feishu-bots/:name/test",
					200,
					{ kind: "feishu_bot_tested", name: "值班群", ok: false },
				],
				[
					"DELETE /projects/:project/feishu-bots/:name",
					204,
					{ kind: "feishu_bot_removed", name: "值班群" },
				],
			]),
		);
	});

	it("做了什么（#1119）：会话的建、改「联调时可以使用项目密钥」、改勾选、登记会话构建、说话、停止、结束，批准和拒绝待批准的操作，都写明是哪个会话；和原来一样的写（幂等成功）不算做了什么", async () => {
		const { headers: root } = await outsiderAdmin(accounts, "default", "root9");
		const step = async (method: string, path: string, status: number, body?: unknown) => {
			clock.advance(1000);
			const res = await call(method, path, root, body);
			expect(res.status, JSON.stringify(res.body)).toBe(status);
			return res.body as Record<string, unknown>;
		};
		const scenario = (
			await step("POST", "/projects/default/orchestrations", 201, { name: "联调用的" })
		).id as string;
		const session = (await step("POST", "/projects/default/sessions", 201, {})).id as string;
		const title = (await call("GET", `/sessions/${session}`, root)).body as { title: string };
		const at = `/sessions/${session}`;
		const grants = { scenarios: [scenario], agents: [], feishu_bots: [] };
		const item = { kind: "scenarios", item: scenario };
		// 每一种写都再做一次和原来一样的（幂等成功、什么都没改）：只有接口和状态码，没有「做了什么」。
		await step("PATCH", at, 200, { use_project_secrets: true });
		await step("PATCH", at, 200, { use_project_secrets: true });
		await step("PUT", `${at}/grants`, 200, grants);
		await step("PUT", `${at}/grants`, 200, grants);
		await step("POST", `${at}/grants/add`, 200, item); // 已经勾上了
		await step("POST", `${at}/grants/remove`, 200, item);
		await step("POST", `${at}/grants/remove`, 200, item); // 已经没有了
		await step("POST", `${at}/grants/add`, 200, item);
		clock.advance(1000);
		const build = `1.0.0+${sessionBuildTag(session)}.1`;
		const registered = await plane().fetch(`${at}/builds`, {
			...publishInit(
				packageArchive(packageMetadata({ name: "probe-session", version: build }), {
					[`probe_session-${build}-py3-none-any.whl`]: new TextEncoder().encode("wheel"),
				}),
			),
			credentials: "omit",
			headers: { "content-type": "application/octet-stream", ...root },
		});
		expect(registered.status, await registered.clone().text()).toBe(201);
		clock.advance(1000);
		await step("POST", `${at}/messages`, 200, { text: "把联调用的场景跑一遍" });
		await step("POST", `${at}/stop`, 200);
		await step("POST", `${at}/stop`, 200); // 已经空闲，没有可停的
		await step("POST", `${at}/end`, 200);
		await step("POST", `${at}/end`, 200); // 已经结束了

		// 编辑者的会话令牌越权保存场景：待批准的操作，平台管理员批准一条、拒绝一条。
		const editorId = await accounts.user("default_editor");
		await accounts.member("default", editorId, "editor");
		const asked = await accounts.session(editorId, "default", { title: "改联调用的场景" });
		const sessionToken = bearer(
			await accounts.sessionTokenIn(asked, editorId, "default", {
				scopes: ["read", "run", "edit", "session_build"],
			}),
		);
		const pending = async (base: number) => {
			const res = await call("POST", `/orchestrations/${scenario}/versions`, sessionToken, {
				base_version: base,
				document: DOCUMENT,
			});
			expect(res.status, JSON.stringify(res.body)).toBe(202);
			return (res.body as { pending_operation: { id: string } }).pending_operation.id;
		};
		const first = await pending(0);
		await step("POST", `/sessions/${asked}/operations/${first}/approve`, 200);
		const second = await pending(1);
		await step("POST", `/sessions/${asked}/operations/${second}/reject`, 200);

		const mine = { session_id: session, title: title.title };
		// 第一句话给会话起了标题：之后的几条记的是那时的标题。
		const named = { session_id: session, title: "把联调用的场景跑一遍" };
		const theirs = { session_id: asked, title: "改联调用的场景" };
		const granted = { grant: "scenarios", item: scenario, item_name: "联调用的" };
		await vi.waitFor(async () => {
			// 批准之后控制面以批准人（平台管理员）的身份重放原请求：那也是靠他的权限做的写，另记一条，写明存出的版本。
			// 它和批准那一条是同一个时刻（时钟不走），两条的先后按随机的 ID：先拿出来单独核对。
			const recorded = await actions("default", root);
			const replay = [
				"POST /orchestrations/:id/versions",
				201,
				{ kind: "scenario_version_saved", scenario_id: scenario, name: "联调用的", version: 1 },
			];
			expect(recorded.filter(([route]) => route === replay[0])).toEqual([replay]);
			expect(recorded.filter(([route]) => route !== replay[0])).toEqual([
				[
					"POST /projects/:project/orchestrations",
					201,
					{ kind: "scenario_created", scenario_id: scenario, name: "联调用的" },
				],
				["POST /projects/:project/sessions", 201, { kind: "session_created", ...mine }],
				[
					"PATCH /sessions/:id",
					200,
					{ kind: "session_project_secrets_changed", ...mine, use_project_secrets: true },
				],
				["PATCH /sessions/:id", 200, null],
				["PUT /sessions/:id/grants", 200, { kind: "session_grants_replaced", ...mine }],
				["PUT /sessions/:id/grants", 200, null],
				["POST /sessions/:id/grants/add", 200, null],
				[
					"POST /sessions/:id/grants/remove",
					200,
					{ kind: "session_grant_changed", ...mine, ...granted, added: false },
				],
				["POST /sessions/:id/grants/remove", 200, null],
				[
					"POST /sessions/:id/grants/add",
					200,
					{ kind: "session_grant_changed", ...mine, ...granted, added: true },
				],
				[
					"POST /sessions/:id/builds",
					201,
					{ kind: "session_build_registered", ...mine, name: "probe-session", version: build },
				],
				["POST /sessions/:id/messages", 200, { kind: "session_message_sent", ...named }],
				["POST /sessions/:id/stop", 200, { kind: "session_stopped", ...named }],
				["POST /sessions/:id/stop", 200, null],
				["POST /sessions/:id/end", 200, { kind: "session_ended", ...named }],
				["POST /sessions/:id/end", 200, null],
				[
					"POST /sessions/:id/operations/:operation/approve",
					200,
					{
						kind: "pending_operation_decided",
						...theirs,
						approved: true,
						operation: "scenario",
						status: "succeeded",
					},
				],
				[
					"POST /sessions/:id/operations/:operation/reject",
					200,
					{
						kind: "pending_operation_decided",
						...theirs,
						approved: false,
						operation: "scenario",
						status: "rejected",
					},
				],
			]);
		});
	});

	it("他是只读成员、改场景靠平台管理员的权限：记下，标出当时的角色；编辑者自己的写不记", async () => {
		await accounts.project("beta");
		const rootId = await accounts.user("root2", { admin: true });
		await accounts.member("beta", rootId, "read_only");
		const root = bearer(await accounts.personalToken(rootId));
		const editorId = await accounts.user("editor2");
		await accounts.member("beta", editorId, "editor");
		const editor = bearer(await accounts.personalToken(editorId));

		expect(
			(await call("POST", "/projects/beta/orchestrations", editor, { name: "编辑者的" })).status,
		).toBe(201);
		clock.advance(1000);
		expect(
			(await call("POST", "/projects/beta/orchestrations", root, { name: "管理员的" })).status,
		).toBe(201);
		await vi.waitFor(async () => {
			expect(brief((await page("beta", editor)).body)).toEqual([
				["POST /projects/:project/orchestrations", "scenario", null, "read_only", 201],
			]);
		});
	});

	it("分页：从新到旧，前一页的 before 接着读，读完是 null；游标不对、改过、是别的项目的都 400", async () => {
		await accounts.project("gamma");
		const rootId = await accounts.user("root3", { admin: true });
		const root = bearer(await accounts.personalToken(rootId));
		const names: string[] = [];
		for (let i = 0; i < 5; i += 1) {
			names.push(`m${i}`);
			await accounts.user(`m${i}`);
			// 两条的时间相同：按 ID 排，翻页也不漏不重。
			if (i !== 2) clock.advance(1000);
			expect(
				(await call("PUT", `/projects/gamma/members/m${i}`, root, { role: "read_only" })).status,
			).toBe(200);
		}
		const seen: string[] = [];
		let before: string | null = null;
		let pages = 0;
		do {
			const query: string = `?limit=2${before === null ? "" : `&before=${encodeURIComponent(before)}`}`;
			const res = await page("gamma", root, query);
			expect(res.status).toBe(200);
			expect(res.body.actions.length).toBeLessThanOrEqual(2);
			seen.push(...res.body.actions.map((a) => a.id));
			before = res.body.before;
			pages += 1;
		} while (before !== null);
		expect(pages).toBe(3);
		const all = (await page("gamma", root)).body.actions;
		expect(seen).toEqual(all.map((a) => a.id));
		expect(new Set(seen).size).toBe(5);
		const times = all.map((a) => Date.parse(a.at));
		expect([...times].sort((a, b) => b - a)).toEqual(times);

		// 格式对、但不是控制面给这个项目发出去的：改过时间、改过 ID、别的项目的记录。合法的游标照常翻页（上面）。
		const firstPage = await page("gamma", root, "?limit=2");
		const issued = firstPage.body.before as string;
		const [atPart, idPart] = issued.split(".") as [string, string];
		const shifted = `${(Number.parseInt(atPart, 36) + 1).toString(36)}.${idPart}`;
		const otherId = `${atPart}.00000000-0000-4000-8000-000000000000`;
		await accounts.project("gamma2");
		await accounts.user("n0");
		expect(
			(await call("PUT", "/projects/gamma2/members/n0", root, { role: "read_only" })).status,
		).toBe(200);
		const [elsewhere] = (await page("gamma2", root)).body.actions;
		const foreign = `${Date.parse(elsewhere?.at ?? "").toString(36)}.${elsewhere?.id}`;
		expect((await page("gamma2", root, `?before=${encodeURIComponent(foreign)}`)).status).toBe(200);
		for (const cursor of [
			"x",
			"abc.def",
			`${"z".repeat(12)}.00000000-0000-4000-8000-000000000000`,
			shifted,
			otherId,
			foreign,
		]) {
			const res = await call("GET", `/projects/gamma/admin-actions?before=${cursor}`, root);
			expect([res.status, (res.body as { error: { code: string } }).error.code], cursor).toEqual([
				400,
				"invalid_request",
			]);
		}
	});

	it("不是成员的人看不到（404）；不带凭据 401；别的项目的记录不出现", async () => {
		await accounts.project("delta");
		await accounts.project("epsilon");
		const rootId = await accounts.user("root4", { admin: true });
		const root = bearer(await accounts.personalToken(rootId));
		await accounts.user("mdelta");
		expect(
			(await call("PUT", "/projects/delta/members/mdelta", root, { role: "read_only" })).status,
		).toBe(200);
		const outsiderId = await accounts.user("outsider");
		await accounts.member("epsilon", outsiderId, "project_admin");
		const outsider = bearer(await accounts.personalToken(outsiderId));
		expect((await page("delta", outsider)).status).toBe(404);
		expect((await page("epsilon", outsider)).body.actions).toEqual([]);
		const anonymous = await cp.fetch("/projects/delta/admin-actions", { credentials: "omit" });
		expect(anonymous.status).toBe(401);
	});
});

// 工作台登记之后整个部署只接受 Agent 凭据（不能撤回），所以 Agent 和工作台的写单独用一个控制面。
describe("平台管理员的操作记录：Agent 和工作台", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	const agents: FakeAgent[] = [];
	const { call, actions } = client(() => cp);

	beforeAll(async () => {
		cp = await startTestControlPlane({ version: "2.0.0" });
		accounts = new TestAccounts(cp.database.url);
	});
	afterAll(async () => {
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		await accounts?.close();
		await cp?.close();
	});

	it("做了什么（#1119）：签发、吊销 Agent 凭据，登记工作台，立即更新，停用、恢复 Agent，注册、吊销开发 Agent，都写明是哪台；和原来一样的写不算做了什么", async () => {
		const rootId = await accounts.user("root10", { admin: true });
		const root = bearer(await accounts.personalToken(rootId));
		const step = async (method: string, path: string, status: number, body?: unknown) => {
			(cp.clock as ManualClock).advance(1000);
			const res = await call(method, path, root, body);
			expect(res.status, JSON.stringify(res.body)).toBe(status);
			return res.body as Record<string, unknown>;
		};
		const issued = (await step("POST", "/projects/default/agents/wb/credentials", 201)) as {
			credential: { id: string; prefix: string };
			token: string;
		};
		agents.push(await FakeAgent.connect(cp.grpcUrl, { name: "wb", token: issued.token }));
		await step("PUT", "/projects/default/workbench", 200, { agent: "wb" });
		// 每一种写都再做一次和原来一样的（幂等成功、什么都没改）：只有接口和状态码，没有「做了什么」。
		await step("PUT", "/projects/default/workbench", 200, { agent: "wb" });
		// 版本和控制面不一致、正在等任务结束的 Agent：立即更新。
		const old = await FakeAgent.connect(cp.grpcUrl, { name: "agent-old", agentVersion: "1.0.0" });
		agents.push(old);
		old.send({
			case: "heartbeat",
			value: {
				runningTasks: [],
				update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 0 },
			},
		});
		await old.sync();
		await step("POST", "/projects/default/agents/agent-old/update-now", 200);
		await step("POST", "/projects/default/agents/agent-old/disable", 204);
		await step("POST", "/projects/default/agents/agent-old/disable", 204);
		await step("POST", "/projects/default/agents/agent-old/enable", 204);
		await step("POST", "/projects/default/agents/agent-old/enable", 204);
		const dev = (await step("POST", "/projects/default/dev-agents", 201, { host: "laptop" })) as {
			name: string;
		};
		await step("DELETE", `/projects/default/dev-agents/${dev.name}`, 204);
		await step("DELETE", `/projects/default/dev-agents/${dev.name}`, 204);
		const credential = `/projects/default/agents/wb/credentials/${issued.credential.id}`;
		await step("DELETE", credential, 204);
		await step("DELETE", credential, 204);

		await vi.waitFor(async () =>
			expect(await actions("default", root)).toEqual([
				[
					"POST /projects/:project/agents/:name/credentials",
					201,
					{ kind: "agent_credential_issued", agent: "wb", prefix: issued.credential.prefix },
				],
				[
					"PUT /projects/:project/workbench",
					200,
					{ kind: "workbench_registered", agent: "wb", previous: null },
				],
				["PUT /projects/:project/workbench", 200, null],
				[
					"POST /projects/:project/agents/:name/update-now",
					200,
					{ kind: "agent_updated_now", agent: "agent-old", terminated: 0 },
				],
				[
					"POST /projects/:project/agents/:name/disable",
					204,
					{ kind: "agent_disabled", agent: "agent-old" },
				],
				["POST /projects/:project/agents/:name/disable", 204, null],
				[
					"POST /projects/:project/agents/:name/enable",
					204,
					{ kind: "agent_enabled", agent: "agent-old" },
				],
				["POST /projects/:project/agents/:name/enable", 204, null],
				[
					"POST /projects/:project/dev-agents",
					201,
					{ kind: "dev_agent_registered", agent: dev.name },
				],
				[
					"DELETE /projects/:project/dev-agents/:name",
					204,
					{ kind: "dev_agent_revoked", agent: dev.name },
				],
				["DELETE /projects/:project/dev-agents/:name", 204, null],
				[
					"DELETE /projects/:project/agents/:name/credentials/:id",
					204,
					{ kind: "agent_credential_revoked", agent: "wb", prefix: issued.credential.prefix },
				],
				["DELETE /projects/:project/agents/:name/credentials/:id", 204, null],
			]),
		);
	});
});

describe("平台管理员的操作的写法和用例对得上（#1119）", () => {
	it("ADMIN_DONE_BY_ROUTE（和建项目的 ADMIN_DONE_OUTSIDE_ROUTES）里的每一对（接口、种类）上面都有用例写出来，写出来的也都在表里", () => {
		const table = new Set(
			Object.entries({ ...ADMIN_DONE_BY_ROUTE, ...ADMIN_DONE_OUTSIDE_ROUTES }).flatMap(
				([route, kinds]) => kinds.map((kind) => pair(route, kind)),
			),
		);
		expect([...table].filter((p) => !seen.has(p)).sort()).toEqual([]);
		expect([...seen].filter((p) => !table.has(p)).sort()).toEqual([]);
	});
});
