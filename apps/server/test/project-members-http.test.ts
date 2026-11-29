// 项目和成员的接口（#499，ADR 0029「用户、项目与角色」）：真实控制面和数据库。列出我能进的项目（只列我是成员的，平台管理员看全部）、
// 改显示名、成员的列出和增删改；列成员要「读」，改要「管理」、只认人；不能移除或降级最后一位项目管理员（并发时也只有一个成功），
// 平台管理员能在没有管理员的项目里加回一位；移出之后他的登录、个人令牌、会话令牌下一个请求起就进不了这个项目。
import type { ProjectList, ProjectMember, ProjectView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bearer, TestAccounts } from "./support/credentials.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;
interface ApiError {
	error: { code: string; message: string };
}

describe("项目和成员的接口", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	/** 每个用例自己的项目，互不影响；`n` 是用例的序号。 */
	let n = 0;
	const ids: Record<string, string> = {};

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
	/** 建一个用户（登录名就是 `login`），可选地加进项目；返回他的个人令牌的请求头。 */
	const person = async (
		login: string,
		memberships: Record<string, "read_only" | "editor" | "project_admin"> = {},
		options: { admin?: boolean; tokenProject?: string; scopes?: string[] } = {},
	): Promise<Headers> => {
		ids[login] = await accounts.user(login, { admin: options.admin ?? false });
		for (const [project, role] of Object.entries(memberships)) {
			await accounts.project(project);
			await accounts.member(project, ids[login], role);
		}
		return bearer(
			await accounts.personalToken(ids[login], {
				...(options.tokenProject && { project: options.tokenProject }),
				...(options.scopes && { scopes: options.scopes }),
			}),
		);
	};
	const fresh = async () => {
		n += 1;
		return accounts.project(`p${n}`);
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
	});
	afterAll(async () => {
		await db?.end();
		await accounts?.close();
		await cp?.close();
	});

	describe("列出我能进的项目", () => {
		it("只列我是成员的项目，带我的角色和范围；平台管理员看到全部，不是成员的角色是 null", async () => {
			await accounts.project("list-a");
			await accounts.project("list-b");
			const amy = await person("amy", { "list-a": "read_only" });
			const res = await call("GET", "/projects", amy);
			expect(res.status).toBe(200);
			expect((res.body as ProjectList).projects).toEqual([
				{ id: "list-a", display_name: "list-a", role: "read_only", scopes: ["read"] },
			]);

			const root = await person("root", { "list-a": "editor" }, { admin: true });
			const all = (await call("GET", "/projects", root)).body as ProjectList;
			const byId = new Map(all.projects.map((p) => [p.id, p]));
			expect([...byId.keys()]).toEqual(
				expect.arrayContaining(["default", "public", "list-a", "list-b"]),
			);
			expect(byId.get("list-a")?.role).toBe("editor");
			expect(byId.get("list-b")).toMatchObject({
				role: null,
				scopes: expect.arrayContaining(["manage"]),
			});
		});

		it("个人令牌：限定了项目只列那一个，范围是令牌的范围和角色的交集", async () => {
			await accounts.project("tok-a");
			const limited = await person(
				"tim",
				{ default: "editor", "tok-a": "project_admin" },
				{ tokenProject: "tok-a", scopes: ["read", "manage"] },
			);
			expect(((await call("GET", "/projects", limited)).body as ProjectList).projects).toEqual([
				{ id: "tok-a", display_name: "tok-a", role: "project_admin", scopes: ["read", "manage"] },
			]);
		});

		it("一个项目都不属于是空列表；项目令牌、会话令牌是 403，不带凭据是 401", async () => {
			expect((await call("GET", "/projects", await person("nobody"))).body).toEqual({
				projects: [],
			});
			const project = bearer(await accounts.projectToken("default"));
			expect((await call("GET", "/projects", project)).status).toBe(403);
			const session = bearer(await accounts.sessionToken(ids.nobody as string, "default"));
			expect((await call("GET", "/projects", session)).status).toBe(403);
			const res = await cp.fetch("/projects", { credentials: "omit" });
			expect(res.status).toBe(401);
		});
	});

	describe("改显示名", () => {
		it("项目管理员能改，响应带他的角色和范围；编辑者 403，不是成员 404，空的显示名 400", async () => {
			const p = await fresh();
			const admin = await person(`ra${n}`, { [p]: "project_admin" });
			const editor = await person(`re${n}`, { [p]: "editor" });
			const outsider = await person(`ro${n}`);
			const res = await call("PATCH", `/projects/${p}`, admin, { display_name: "  支付线  " });
			expect(res.status).toBe(200);
			expect(res.body as ProjectView).toMatchObject({
				id: p,
				display_name: "支付线",
				role: "project_admin",
			});
			const listed = ((await call("GET", "/projects", admin)).body as ProjectList).projects;
			expect(listed.find((x) => x.id === p)?.display_name).toBe("支付线");
			expect((await call("PATCH", `/projects/${p}`, editor, { display_name: "x" })).status).toBe(
				403,
			);
			expect((await call("PATCH", `/projects/${p}`, outsider, { display_name: "x" })).status).toBe(
				404,
			);
			expect((await call("PATCH", `/projects/${p}`, admin, { display_name: "  " })).status).toBe(
				400,
			);
		});
	});

	describe("成员", () => {
		it("只读成员、编辑者都能列成员（同事和角色，要「读」，不要「管理」）；不是成员 404", async () => {
			const p = await fresh();
			const reader = await person(`ma${n}`, { [p]: "read_only" });
			await person(`mb${n}`, { [p]: "project_admin" });
			const editor = await person(`md${n}`, { [p]: "editor" });
			for (const headers of [reader, editor]) {
				const res = await call("GET", `/projects/${p}/members`, headers);
				expect(res.status).toBe(200);
				expect(
					(res.body as { members: ProjectMember[] }).members.map((m) => [m.login_name, m.role]),
				).toEqual([
					[`ma${n}`, "read_only"],
					[`mb${n}`, "project_admin"],
					[`md${n}`, "editor"],
				]);
			}
			expect((await call("GET", `/projects/${p}/members`, await person(`mc${n}`))).status).toBe(
				404,
			);
		});

		it("项目管理员按登录名加人、改角色、移除；加进来的人下一个请求就能读，移除后 404；没有这个用户 404 user_not_found", async () => {
			const p = await fresh();
			const admin = await person(`aa${n}`, { [p]: "project_admin" });
			const bob = await person(`ab${n}`);
			expect((await call("GET", `/projects/${p}/orchestrations`, bob)).status).toBe(404);

			const added = await call("PUT", `/projects/${p}/members/ab${n}`, admin, {
				role: "read_only",
			});
			expect(added.status).toBe(200);
			expect(added.body as ProjectMember).toMatchObject({
				login_name: `ab${n}`,
				role: "read_only",
				disabled: false,
			});
			expect((await call("GET", `/projects/${p}/orchestrations`, bob)).status).toBe(200);

			const changed = await call("PUT", `/projects/${p}/members/ab${n}`, admin, { role: "editor" });
			expect((changed.body as ProjectMember).role).toBe("editor");
			expect((changed.body as ProjectMember).joined_at).toBe(
				(added.body as ProjectMember).joined_at,
			);

			expect((await call("DELETE", `/projects/${p}/members/ab${n}`, admin)).status).toBe(204);
			expect((await call("GET", `/projects/${p}/orchestrations`, bob)).status).toBe(404);
			const again = await call("DELETE", `/projects/${p}/members/ab${n}`, admin);
			expect([again.status, (again.body as ApiError).error.code]).toEqual([
				404,
				"member_not_found",
			]);
			const unknown = await call("PUT", `/projects/${p}/members/nosuch${n}`, admin, {
				role: "editor",
			});
			expect([unknown.status, (unknown.body as ApiError).error.code]).toEqual([
				404,
				"user_not_found",
			]);
		});

		it("只读成员写场景被拒；编辑者、带全部范围的项目令牌、会话令牌都不能管成员", async () => {
			const p = await fresh();
			const reader = await person(`wa${n}`, { [p]: "read_only" });
			const editor = await person(`wb${n}`, { [p]: "editor" });
			await person(`wc${n}`, { [p]: "project_admin" });
			expect(
				(await call("POST", `/projects/${p}/orchestrations`, reader, { name: "x" })).status,
			).toBe(403);
			expect(
				(await call("POST", `/projects/${p}/orchestrations`, editor, { name: "x" })).status,
			).toBe(201);

			const promote = { role: "project_admin" };
			expect((await call("PUT", `/projects/${p}/members/wb${n}`, editor, promote)).status).toBe(
				403,
			);
			expect((await call("DELETE", `/projects/${p}/members/wa${n}`, editor)).status).toBe(403);
			const projectToken = bearer(await accounts.projectToken(p));
			expect(
				(await call("PUT", `/projects/${p}/members/wb${n}`, projectToken, promote)).status,
			).toBe(403);
			const session = bearer(await accounts.sessionToken(ids[`wb${n}`] as string, p));
			expect((await call("PUT", `/projects/${p}/members/wb${n}`, session, promote)).status).toBe(
				403,
			);
			// 都没有生效。
			const members = (
				(await call("GET", `/projects/${p}/members`, reader)).body as { members: ProjectMember[] }
			).members;
			expect(members.map((m) => m.role)).toEqual(["read_only", "editor", "project_admin"]);
		});
	});

	describe("最后一位项目管理员", () => {
		it("不能移除或降级最后一位项目管理员（409 last_project_admin）；有两位时可以，剩下的那位又不行", async () => {
			const p = await fresh();
			const first = await person(`la${n}`, { [p]: "project_admin" });
			const demote = { role: "editor" };
			for (const [method, body] of [
				["PUT", demote],
				["DELETE", undefined],
			] as const) {
				const res = await call(method, `/projects/${p}/members/la${n}`, first, body);
				expect([res.status, (res.body as ApiError).error.code], method).toEqual([
					409,
					"last_project_admin",
				]);
			}
			// 加一位，第一位就能退下来（降级自己），之后第二位成了最后一位。
			const second = await person(`lb${n}`);
			expect(
				(await call("PUT", `/projects/${p}/members/lb${n}`, first, { role: "project_admin" }))
					.status,
			).toBe(200);
			expect((await call("PUT", `/projects/${p}/members/la${n}`, first, demote)).status).toBe(200);
			const res = await call("DELETE", `/projects/${p}/members/lb${n}`, second);
			expect(res.status).toBe(409);
			// 升级、加人不受这条限制：最后一位改成项目管理员（不变）照常成功。
			expect(
				(await call("PUT", `/projects/${p}/members/lb${n}`, second, { role: "project_admin" }))
					.status,
			).toBe(200);
		});

		it("两位项目管理员同时降级对方：只有一个成功，项目里总留下一位", async () => {
			const p = await fresh();
			const a = await person(`ca${n}`, { [p]: "project_admin" });
			const b = await person(`cb${n}`, { [p]: "project_admin" });
			const results = await Promise.all([
				call("PUT", `/projects/${p}/members/cb${n}`, a, { role: "editor" }),
				call("PUT", `/projects/${p}/members/ca${n}`, b, { role: "editor" }),
			]);
			const statuses = results.map((r) => r.status).sort();
			// 后做的那个：要么撞上最后一位（409），要么它的发起人已经被降成编辑者（403）。
			expect(statuses[0]).toBe(200);
			expect([403, 409]).toContain(statuses[1]);
			const { rows } = await db.query(
				"select count(*)::int as admins from project_members where project_id = $1 and role = 'project_admin'",
				[p],
			);
			expect(rows[0].admins).toBe(1);
		});

		it("项目已经没有项目管理员时，不是成员的平台管理员能加回一位，这次写记进平台管理员越权写的记录", async () => {
			const p = await fresh();
			const left = await person(`ra${n}x`, { [p]: "editor" });
			const root = await person(`rr${n}`, {}, { admin: true });
			expect(
				(await call("PUT", `/projects/${p}/members/ra${n}x`, left, { role: "project_admin" }))
					.status,
			).toBe(403);
			expect((await call("PATCH", `/projects/${p}`, left, { display_name: "改名" })).status).toBe(
				403,
			);
			const res = await call("PUT", `/projects/${p}/members/ra${n}x`, root, {
				role: "project_admin",
			});
			expect(res.status).toBe(200);
			// 角色真的变了：之后读成员列表是项目管理员，提升之前被拒的管理操作现在能做。
			const members = (await call("GET", `/projects/${p}/members`, left)).body as {
				members: ProjectMember[];
			};
			expect(members.members.map((m) => [m.login_name, m.role])).toEqual([
				[`ra${n}x`, "project_admin"],
			]);
			expect((await call("PATCH", `/projects/${p}`, left, { display_name: "改名" })).status).toBe(
				200,
			);
			// 状态码是响应发出之后才回填的：等回填完成再核对整条记录。
			await vi.waitFor(async () => {
				const { rows } = await db.query(
					"select route, resource_kind, user_id, member_role, status from platform_admin_actions where project_id = $1",
					[p],
				);
				expect(rows).toEqual([
					{
						route: "PUT /projects/:project/members/:login_name",
						resource_kind: "project",
						user_id: ids[`rr${n}`],
						member_role: null,
						status: 200,
					},
				]);
			});
		});
	});

	it("移出之后，他的登录 Cookie、个人令牌、他发起的会话的令牌下一个请求起都进不了这个项目（404）", async () => {
		const p = await fresh();
		const admin = await person(`xa${n}`, { [p]: "project_admin" });
		const personal = await person(`xb${n}`, { [p]: "editor" });
		const userId = ids[`xb${n}`] as string;
		const cookie = { cookie: `sfly_login=${await accounts.login(userId)}` };
		const session = bearer(await accounts.sessionToken(userId, p));
		const credentials = { cookie, personal, session };
		for (const [name, headers] of Object.entries(credentials)) {
			expect((await call("GET", `/projects/${p}/orchestrations`, headers)).status, name).toBe(200);
		}
		expect((await call("DELETE", `/projects/${p}/members/xb${n}`, admin)).status).toBe(204);
		for (const [name, headers] of Object.entries(credentials)) {
			expect((await call("GET", `/projects/${p}/orchestrations`, headers)).status, name).toBe(404);
		}
		expect(((await call("GET", "/projects", personal)).body as ProjectList).projects).toEqual([]);
	});
});
