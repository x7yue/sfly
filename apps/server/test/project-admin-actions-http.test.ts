// 平台管理员的操作记录（`GET /projects/:project/admin-actions`，#499 D，ADR 0029「用户、项目与角色」）：真实控制面和数据库。
// 项目里的任何人（「读」）都看得到平台管理员在这里的写：他不是成员时的写（改场景、加成员），他是成员、但角色不够、靠平台管理员的权限
// 才通过的写（标出当时的角色）；角色本来就够的写不在这一页。从新到旧分页，游标不对 400；不是成员的人和别的项目的记录看不到。
import type { AdminActionPage } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bearer, TestAccounts } from "./support/credentials.js";
import type { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("平台管理员的操作记录", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let clock: ManualClock;

	const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
		const res = await cp.fetch(path, {
			method,
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return { status: res.status, body: res.status === 204 ? undefined : await res.json() };
	};
	const page = async (project: string, headers: Headers, query = "") => {
		const res = await call("GET", `/projects/${project}/admin-actions${query}`, headers);
		return { status: res.status, body: res.body as AdminActionPage };
	};
	/** 每条记录里测试关心的字段（ID、时间另外看）。 */
	const brief = (p: AdminActionPage) =>
		p.actions.map((a) => [a.route, a.resource_kind, a.resource_id, a.member_role, a.status]);

	beforeAll(async () => {
		cp = await startTestControlPlane();
		clock = cp.clock as ManualClock;
		accounts = new TestAccounts(cp.database.url);
	});
	afterAll(async () => {
		await accounts?.close();
		await cp?.close();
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

	it("做了什么（#1089）：加成员、改角色、移除成员、建场景、保存版本、建项目时授予第一位项目管理员都写明对象；没做成的、别的写没有", async () => {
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
		// 没做成的（404）和这一版没有写明的写（改场景的名称）照旧只有接口和资源。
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
				[200, null],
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
