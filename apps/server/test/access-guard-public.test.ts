// 契约路由上的访问检查：公共项目（任何凭据都能读它的节点包）和发布节点包到公共项目（只有平台管理员能写）。
// 共享夹具在 support/access-guard-harness.ts；其余主题见同目录的 access-guard{, -scope, -account, -admin}.test.ts（#1026）。
import type { RouteDef } from "@sfly/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { locatorOf } from "../src/auth/access-rules.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { SCOPES } from "../src/auth/scopes.js";
import {
	ALPHA,
	BEFORE,
	type Credentials,
	clock,
	DEFAULT,
	guard,
	login,
	outcome,
	p,
	personal,
	resetAccessGuard,
	route,
	store,
	token,
	USERS,
} from "./support/access-guard-harness.js";

describe("契约路由的访问检查", () => {
	beforeEach(resetAccessGuard);

	describe("公共项目：任何凭据都能读它的节点包", () => {
		// 路径还不带项目（#488）：用 #488 之后的写法构造接口，路径里有 :project 就按它得出项目。
		const publicPackage: RouteDef = {
			...route("GET /projects/:project/packages/:name/versions/:version"),
			path: "/projects/:project/packages/:name/versions/:version",
		};
		const publish: RouteDef = {
			...route("POST /projects/:project/packages"),
			path: "/projects/:project/packages",
		};
		const scenarios: RouteDef = {
			...route("GET /projects/:project/orchestrations"),
			path: "/projects/:project/orchestrations",
		};
		const at = (def: RouteDef, project: string, credentials: Credentials) => ({
			route: def,
			params: { project, name: "sfly-std", version: "0.1.0" },
			...credentials,
		});

		it("不是成员、限定了别的项目的凭据，读公共项目里的节点包照常得到结果", async () => {
			for (const c of [
				login(USERS.stranger),
				personal(USERS.stranger),
				personal(USERS.outsider, { projectId: ALPHA }),
				token({ kind: "project", projectId: ALPHA, scopes: ["read"] }),
			]) {
				expect(outcome(await guard.check(at(publicPackage, "public", c)))).toBe("ok");
			}
		});

		it("只是节点包的读：别的资源、别的项目都照旧；公共项目的写只有平台管理员（403，说明原因）", async () => {
			const c = personal(USERS.stranger);
			expect(outcome(await guard.check(at(scenarios, "public", c)))).toBe(404);
			expect(outcome(await guard.check(at(publicPackage, "alpha", c)))).toBe(404);
			// 公共项目的发布只有平台管理员（#565）：不是成员的、项目管理员都是 403，不是 404。
			for (const who of [c, personal(USERS.boss)]) {
				expect(await guard.check(at(publish, "public", who))).toMatchObject({
					ok: false,
					status: 403,
					code: "forbidden",
					message: expect.stringContaining("公共项目只有平台管理员能写"),
				});
			}
			expect(outcome(await guard.check(at(publish, "public", personal(USERS.admin))))).toBe("ok");
		});

		it("路径里的项目写得不对、项目不存在：404", async () => {
			const c = personal(USERS.admin);
			for (const project of ["Bad_Project", "-x", "", "no-such-project"]) {
				expect(outcome(await guard.check(at(scenarios, project, c))), JSON.stringify(project)).toBe(
					404,
				);
			}
		});
	});

	describe("发布节点包到公共项目：POST /projects/public/packages（#565、#488）", () => {
		const publish = route("POST /projects/:project/packages");
		const check = (credentials: Credentials & { fetchSite?: string }, project = "default") =>
			guard.check({
				route: publish,
				params: { project },
				// 登录 Cookie 要同源的请求才认（./cross-site.ts）：这些测试默认是控制台自己发的请求。
				fetchSite: "same-origin",
				...credentials,
			});
		const DENIED = "公共项目只有平台管理员能写";

		it("发布的项目从路径得出", () => {
			expect(locatorOf(publish)).toEqual({ from: "path", param: "project" });
		});

		it("发布到默认项目：要凭据（不带凭据 401，#494）；带了凭据的项目是默认项目", async () => {
			expect(await check({})).toMatchObject({ ok: false, status: 401 });
			const result = await check(personal(USERS.boss));
			expect(result).toMatchObject({ ok: true, access: { project: "default" } });
		});

		it("平台管理员（登录或个人令牌）指明 public：通过，项目是公共项目，写一条平台管理员的记录", async () => {
			clock.set("2026-06-02T03:04:05.000Z");
			for (const credentials of [login(USERS.admin), personal(USERS.admin, { name: "发布令牌" })]) {
				const result = await check(credentials, "public");
				expect(result).toMatchObject({ ok: true, access: { project: "public" } });
			}
			expect(
				store.adminWrites.map((w) => [w.projectId, w.route, w.resourceKind, w.resourceId]),
			).toEqual([
				["public", "POST /projects/:project/packages", "package", null],
				["public", "POST /projects/:project/packages", "package", null],
			]);
			expect(store.adminWrites[1]).toMatchObject({ tokenName: "发布令牌", userId: USERS.admin.id });
		});

		it("限定了公共项目的平台管理员个人令牌可以；限定了别的项目的不行", async () => {
			expect(
				outcome(await check(personal(USERS.admin, { projectId: p("public") }), "public")),
			).toBe("ok");
			expect(await check(personal(USERS.admin, { projectId: DEFAULT }), "public")).toMatchObject({
				ok: false,
				status: 403,
				message: expect.stringContaining(DENIED),
			});
		});

		it("别的凭据指明 public：403，写明原因（项目管理员、编辑者、只读成员、不是成员的人、项目令牌）", async () => {
			const cases: [string, Credentials][] = [
				["项目管理员的登录", login(USERS.boss)],
				["项目管理员的个人令牌", personal(USERS.boss)],
				["编辑者", personal(USERS.editor)],
				["只读成员", personal(USERS.reader)],
				["不是成员的人", personal(USERS.stranger)],
				["项目令牌（默认项目）", token({ kind: "project", projectId: DEFAULT })],
				["项目令牌（公共项目）", token({ kind: "project", projectId: p("public") })],
				[
					// 限定了公共项目也不行：靠的是凭据种类（项目令牌没有「管理」范围）。
					"项目令牌（公共项目，带全部范围）",
					token({ kind: "project", projectId: p("public"), scopes: [...SCOPES] }),
				],
			];
			for (const [name, credentials] of cases) {
				expect(await check(credentials, "public"), name).toMatchObject({
					ok: false,
					status: 403,
					code: "forbidden",
					message: expect.stringContaining(DENIED),
				});
			}
			expect(store.adminWrites).toEqual([]);
		});

		it("Agent 凭据、任务凭据：403（这个接口不在它们的清单里）；共享令牌、不带凭据：401", async () => {
			store.agentCredentials.set(hashCredential("agent-secret"), {
				kind: "agent",
				projectId: DEFAULT,
				agentName: "agent-a",
				user: null,
				revokedAt: null,
			});
			store.agentCredentials.set(hashCredential("shared-secret"), {
				kind: "shared",
				projectId: DEFAULT,
				agentName: null,
				user: null,
				revokedAt: null,
			});
			expect(outcome(await check({ authorization: "Bearer agent-secret" }, "public"))).toBe(403);
			expect(outcome(await check(token({ kind: "task", projectId: DEFAULT }), "public"))).toBe(403);
			expect(await check({ authorization: "Bearer shared-secret" }, "public")).toMatchObject({
				ok: false,
				status: 401,
				message: expect.stringContaining(DENIED),
			});
			expect(await check({}, "public")).toMatchObject({
				ok: false,
				status: 401,
				code: "unauthorized",
				message: expect.stringContaining(DENIED),
			});
		});

		it("失效的凭据指明 public：仍然是 401，不会退回到放行", async () => {
			expect(outcome(await check(personal(USERS.admin, { revokedAt: BEFORE }), "public"))).toBe(
				401,
			);
			expect(outcome(await check({ authorization: "Bearer unknown" }, "public"))).toBe(401);
		});

		it("跨站的请求带着平台管理员的登录 Cookie 发布：Cookie 不算（和不带凭据一样 401），不写平台管理员的记录", async () => {
			const { cookie } = login(USERS.admin);
			for (const fetchSite of ["cross-site", "same-site"]) {
				const result = await check({ cookie, fetchSite }, "public");
				expect(result, fetchSite).toMatchObject({
					ok: false,
					status: 401,
					code: "unauthorized",
					message: expect.stringContaining(DENIED),
				});
				expect(await check({ cookie, fetchSite })).toMatchObject({ ok: false, status: 401 });
			}
			expect(store.adminWrites).toEqual([]);
			// 对照：同源的同一个 Cookie 通过（上一条用例）。
			expect(await check({ cookie, fetchSite: "same-origin" }, "public")).toMatchObject({
				ok: true,
			});
		});

		it("路径里的项目不存在或写法不对：带凭据的 404，是谁都一样；不带凭据的 401（不透露项目存不存在）", async () => {
			for (const value of ["no-such-project", "Public", "public ", "", "public\u0000"]) {
				for (const credentials of [personal(USERS.admin), personal(USERS.boss)]) {
					expect(outcome(await check(credentials, value)), JSON.stringify(value)).toBe(404);
				}
				expect(outcome(await check({}, value)), JSON.stringify(value)).toBe(401);
			}
		});

		it("指明 public 不影响别的写：公共项目只有平台管理员能写这条规则对每个写接口都一样", async () => {
			const future: RouteDef = {
				...route("POST /projects/:project/orchestrations"),
				path: "/projects/:project/orchestrations",
			};
			const at = (credentials: Credentials) => ({
				route: future,
				params: { project: "public" },
				...credentials,
			});
			expect(outcome(await guard.check(at(personal(USERS.boss))))).toBe(403);
			expect(outcome(await guard.check(at(personal(USERS.admin))))).toBe("ok");
		});

		it("不带凭据、共享令牌写公共项目：401，说明写明只有平台管理员能写；写默认项目也是 401（#494）", async () => {
			store.agentCredentials.set(hashCredential("shared-secret"), {
				kind: "shared",
				projectId: DEFAULT,
				agentName: null,
				user: null,
				revokedAt: null,
			});
			const shared = { authorization: "Bearer shared-secret" };
			const routes: [string, RouteDef][] = [
				["POST /projects/:project/dev-agents", route("POST /projects/:project/dev-agents")],
				[
					"#488 之后的 POST /projects/:project/packages",
					{ ...route("POST /projects/:project/packages"), path: "/projects/:project/packages" },
				],
				[
					"#488 之后的 POST /projects/:project/orchestrations",
					{
						...route("POST /projects/:project/orchestrations"),
						path: "/projects/:project/orchestrations",
					},
				],
			];
			for (const [name, def] of routes) {
				const at = (project: string, credentials: Credentials = {}) => ({
					route: def,
					params: { project },
					fetchSite: "same-origin",
					...credentials,
				});
				expect(await guard.check(at("public")), `${name}：不带凭据`).toMatchObject({
					ok: false,
					status: 401,
					code: "unauthorized",
					message: expect.stringContaining(DENIED),
				});
				expect(await guard.check(at("public", shared)), `${name}：共享令牌`).toMatchObject({
					ok: false,
					status: 401,
					code: "unauthorized",
					message: expect.stringContaining(DENIED),
				});
				// 同样的两种凭据写默认项目也是 401，说明写的是怎么带上凭据。
				for (const credentials of [{}, shared]) {
					expect(await guard.check(at("default", credentials)), `${name}：默认项目`).toMatchObject({
						ok: false,
						status: 401,
						message: expect.stringMatching(/sfly login|登录/),
					});
				}
				// 平台管理员的个人令牌照常通过。
				expect(
					await guard.check(at("public", personal(USERS.admin))),
					`${name}：平台管理员`,
				).toMatchObject({ ok: true });
			}
			// 读公共项目：不带凭据也是 401（说明是怎么带上凭据，不是「只有平台管理员能写」）。
			const read: RouteDef = {
				...route("GET /projects/:project/orchestrations"),
				path: "/projects/:project/orchestrations",
			};
			const reading = await guard.check({ route: read, params: { project: "public" } });
			expect(reading).toMatchObject({ ok: false, status: 401 });
			expect((reading as { message: string }).message).not.toContain(DENIED);
		});

		it("拒绝的说明不带具体的操作：注册开发 Agent、发布、建场景被拒时是同一句", async () => {
			const register = route("POST /projects/:project/dev-agents");
			const result = await guard.check({ route: register, params: { project: "public" } });

			expect(result).toMatchObject({ ok: false, status: 401 });
			expect((result as { message: string }).message).not.toContain("发布节点包");
		});
	});
});
