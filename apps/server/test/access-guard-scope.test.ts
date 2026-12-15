// 契约路由上的访问检查：范围表（每种角色对每个接口，从契约生成）和别的项目的资源（404，不是 403）。
// 共享夹具在 support/access-guard-harness.ts；其余主题见同目录的 access-guard{, -public, -account, -admin}.test.ts（#1026）。

import { beforeEach, describe, expect, it } from "vitest";
import { ACCESS_NOT_FOUND_MESSAGE } from "../src/auth/access-guard.js";
import { routeKey } from "../src/auth/access-rules.js";
import type { StoredUser } from "../src/auth/access-store.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { ROLE_SCOPES, requiredScope, SCOPES } from "../src/auth/scopes.js";
import type { ProjectRole } from "../src/db/schema.js";
import {
	ALPHA,
	type Credentials,
	DEFAULT,
	guard,
	id,
	login,
	loginOnly,
	OUTSIDE_PROJECT,
	outcome,
	personal,
	request,
	resetAccessGuard,
	route,
	run,
	store,
	token,
	USERS,
	unique,
} from "./support/access-guard-harness.js";

describe("契约路由的访问检查", () => {
	beforeEach(resetAccessGuard);

	describe("范围表：每种角色对每个接口的结果（从契约生成）", () => {
		const roles: [string, StoredUser, ProjectRole][] = [
			["只读", USERS.reader, "read_only"],
			["编辑者", USERS.editor, "editor"],
			["项目管理员", USERS.boss, "project_admin"],
		];
		for (const [label, who, role] of roles) {
			it(`${label}：接口要的范围在角色里就通过，不在就 403（登录和令牌的结果一样）`, async () => {
				const credentials = [login(who), personal(who)];
				for (const def of OUTSIDE_PROJECT) {
					const needed = requiredScope(def);
					const expected =
						needed !== null && (ROLE_SCOPES[role] as readonly string[]).includes(needed)
							? "ok"
							: 403;
					for (const [i, c] of credentials.entries()) {
						// 令牌不能签发令牌：签发项目令牌只认登录，个人令牌即使带「管理」范围也是 403。
						const result = i === 1 && loginOnly(def) ? 403 : expected;
						expect(
							outcome(await run(def, c)),
							`${routeKey(def)}（${i === 0 ? "登录" : "令牌"}）`,
						).toBe(result);
					}
				}
			});
		}

		it("通过的请求带着身份：用户、令牌的名称、项目、角色和有效的范围", async () => {
			const bearer = personal(USERS.editor, {
				name: "我的令牌",
				scopes: ["read", "run", "manage"],
			});
			const result = await run(route("POST /runs/:id/cancel"), bearer);
			expect(result).toEqual({
				ok: true,
				access: {
					credential: "personal",
					userId: USERS.editor.id,
					name: "用户2",
					tokenName: "我的令牌",
					loginId: null,
					tokenId: expect.stringMatching(/^token-\d+$/),
					adminActionId: null,
					project: DEFAULT,
					role: "editor",
					// 令牌的范围和编辑者此刻的范围取交集：「管理」没了。
					scopes: ["read", "run"],
				},
			});
			expect(
				await run(route("GET /projects/:project/orchestrations"), login(USERS.reader)),
			).toMatchObject({
				ok: true,
				access: { credential: "login", tokenName: null, scopes: ["read"] },
			});
		});

		it("取令牌的范围和用户此刻的角色的交集：令牌只给了读，编辑者也不能写；令牌给了管理，编辑者也不能管理", async () => {
			expect(
				outcome(
					await run(
						route("POST /projects/:project/orchestrations"),
						personal(USERS.editor, { scopes: ["read"] }),
					),
				),
			).toBe(403);
			expect(
				outcome(
					await run(
						route("POST /projects/:project/feishu-bots"),
						personal(USERS.editor, { scopes: ["read", "manage"] }),
					),
				),
			).toBe(403);
			expect(
				outcome(
					await run(
						route("POST /projects/:project/feishu-bots"),
						personal(USERS.boss, { scopes: ["manage"] }),
					),
				),
			).toBe("ok");
			// 范围是空的，什么都不能做，连读也不行。
			expect(
				outcome(
					await run(
						route("GET /projects/:project/orchestrations"),
						personal(USERS.boss, { scopes: [] }),
					),
				),
			).toBe(403);
		});

		it("项目令牌没有用户，只看自己的范围", async () => {
			const readOnly = token({ kind: "project", projectId: DEFAULT, scopes: ["read"] });
			const runner = token({
				kind: "project",
				projectId: DEFAULT,
				scopes: ["read", "run"],
				name: "CI",
			});
			expect(outcome(await run(route("GET /projects/:project/runs"), readOnly))).toBe("ok");
			expect(outcome(await run(route("POST /runs/:id/cancel"), readOnly))).toBe(403);
			const cancel = await run(route("POST /runs/:id/cancel"), runner);
			expect(cancel).toMatchObject({
				ok: true,
				access: { credential: "project", userId: null, name: "CI", tokenName: "CI", role: null },
			});
			expect(outcome(await run(route("POST /projects/:project/packages"), runner))).toBe(403);
		});

		it("项目令牌不能带「管理」：成员、角色、Agent 和飞书机器人的管理只能由人做，库里写了 manage 也不认", async () => {
			const everything = token({ kind: "project", projectId: DEFAULT, scopes: [...SCOPES] });
			const manager = token({ kind: "project", projectId: DEFAULT, scopes: ["read", "manage"] });
			for (const c of [everything, manager]) {
				expect(outcome(await run(route("POST /projects/:project/feishu-bots"), c))).toBe(403);
				expect(
					outcome(await run(route("POST /projects/:project/agents/:name/update-now"), c)),
				).toBe(403);
				expect(outcome(await run(route("GET /projects/:project/feishu-bots"), c))).toBe("ok");
			}
			// 别的范围照常：带了全部范围的项目令牌能运行、编辑、发布。
			expect(outcome(await run(route("POST /orchestrations/:id/runs"), everything))).toBe("ok");
			expect(outcome(await run(route("POST /projects/:project/packages"), everything))).toBe("ok");
			// 人的凭据不受影响：项目管理员照样管理。
			expect(
				outcome(await run(route("POST /projects/:project/feishu-bots"), personal(USERS.boss))),
			).toBe("ok");
		});

		it("没有人和程序能调用的接口（任务的写：上传产物只给 Agent 凭据）：403，管理员也不行", async () => {
			const upload = route("PUT /tasks/:id/artifacts/*");
			for (const c of [login(USERS.boss), personal(USERS.boss), login(USERS.admin)]) {
				expect(outcome(await run(upload, c))).toBe(403);
			}
		});

		it("开发 Agent 的注册和吊销只有人能做：项目令牌范围再够也是 403，登录的用户和个人令牌走范围表；读照常", async () => {
			const writes = [
				"POST /projects/:project/dev-agents",
				"DELETE /projects/:project/dev-agents/:name",
			];
			// 项目令牌（服务账号，没有用户）带着全部范围：范围表里开发 Agent 的写要「编辑」，它有，但凭据不是人。
			const projectToken = token({ kind: "project", projectId: DEFAULT, name: "ci" });
			for (const key of writes) {
				expect(await run(route(key), projectToken), `项目令牌 ${key}`).toMatchObject({
					ok: false,
					status: 403,
					message: expect.stringContaining("项目令牌不能做这件事"),
				});
			}
			// 同一个项目令牌的读：按范围，照常（Agent 的列表）。
			expect(outcome(await run(route("GET /projects/:project/agents"), projectToken))).toBe("ok");
			// 项目令牌在别的项目：404，不是 403（不泄露）。
			for (const key of writes) {
				expect(outcome(await run(route(key), projectToken, "alpha")), `别的项目 ${key}`).toBe(404);
			}
			// 人：登录和个人令牌，编辑者放行；只读成员没有「编辑」范围，403 是范围表的那一条。
			for (const key of writes) {
				expect(outcome(await run(route(key), login(USERS.editor))), `登录 ${key}`).toBe("ok");
				expect(outcome(await run(route(key), personal(USERS.editor))), `个人令牌 ${key}`).toBe(
					"ok",
				);
				expect(outcome(await run(route(key), login(USERS.reader))), `只读 ${key}`).toBe(403);
			}
			// 令牌只给了读范围的个人令牌：范围不够，403。
			const readOnlyToken = personal(USERS.editor, { scopes: ["read"] });
			for (const key of writes) {
				expect(outcome(await run(route(key), readOnlyToken)), `只读令牌 ${key}`).toBe(403);
			}
			// Agent 凭据（接口清单里没有开发 Agent 的接口）：写都是 403。
			const secret = unique("sfly_agt");
			store.agentCredentials.set(hashCredential(secret), {
				kind: "agent",
				projectId: DEFAULT,
				agentName: "agent-a",
				user: null,
				revokedAt: null,
			});
			const agent = { authorization: `Bearer ${secret}` };
			for (const key of writes) {
				expect(outcome(await run(route(key), agent)), `Agent 凭据 ${key}`).toBe(403);
			}
		});
	});

	describe("别的项目的资源和不存在一样：404，不是 403", () => {
		it("不是这个项目的成员：每个接口都是 404，读和写一样，说法也一样", async () => {
			const credentials = [login(USERS.stranger), personal(USERS.stranger), login(USERS.outsider)];
			for (const def of OUTSIDE_PROJECT) {
				for (const c of credentials) {
					const result = await run(def, c);
					expect(result, routeKey(def)).toMatchObject({
						ok: false,
						status: 404,
						code: "not_found",
						message: ACCESS_NOT_FOUND_MESSAGE,
					});
				}
			}
		});

		it("资源不存在、ID 写得不对：和属于别的项目一样的 404（带了凭据的请求；不带凭据的是 401）", async () => {
			const cancel = route("POST /runs/:id/cancel");
			const missing = { ...request(cancel, login(USERS.boss)), params: { id: id(999) } };
			expect(await guard.check(missing)).toMatchObject({
				ok: false,
				status: 404,
				message: ACCESS_NOT_FOUND_MESSAGE,
			});
			for (const bad of ["x", "not-a-uuid", ""]) {
				expect(
					await guard.check({ ...missing, params: { id: bad } }),
					JSON.stringify(bad),
				).toMatchObject({ ok: false, status: 404 });
			}
			// 不带凭据的请求是 401，不透露资源存不存在（#494）。
			expect(
				await guard.check({ ...missing, authorization: undefined, cookie: undefined }),
			).toMatchObject({ ok: false, status: 401 });
		});

		it("限定项目的凭据请求别的项目：404（经场景、经运行、经任务的接口都按资源所在的项目）", async () => {
			const alphaOnly = [
				personal(USERS.boss, { projectId: ALPHA }),
				token({ kind: "project", projectId: ALPHA }),
				personal(USERS.outsider, { projectId: ALPHA }),
			];
			store.setRole("alpha", USERS.boss, "project_admin");
			for (const def of OUTSIDE_PROJECT) {
				for (const c of alphaOnly) {
					// 项目 alpha 里没有这个接口要的资源时（列表和新建，项目是默认项目）：限定的项目不是它。
					expect(outcome(await run(def, c, "default")), routeKey(def)).toBe(404);
				}
			}
			// 对照：限定的项目里的资源通过。
			expect(
				outcome(await run(route("GET /orchestrations/:id"), alphaOnly[0] as Credentials, "alpha")),
			).toBe("ok");
			expect(outcome(await run(route("GET /runs/:id"), alphaOnly[1] as Credentials, "alpha"))).toBe(
				"ok",
			);
			expect(
				outcome(await run(route("GET /tasks/:id/logs"), alphaOnly[2] as Credentials, "alpha")),
			).toBe("ok");
		});

		it("资源在别的项目里（用户是那个项目的成员，不是这个项目的）：404", async () => {
			const bearer = personal(USERS.outsider);
			expect(outcome(await run(route("GET /orchestrations/:id"), bearer, "alpha"))).toBe("ok");
			expect(outcome(await run(route("GET /orchestrations/:id"), bearer, "default"))).toBe(404);
			expect(outcome(await run(route("POST /orchestrations/:id/runs"), bearer, "default"))).toBe(
				404,
			);
		});
	});
});
