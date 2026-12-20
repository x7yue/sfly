// 契约路由上的访问检查（ADR 0029「一处检查」，规格 #489）：鉴权模块不依赖 Fastify，这里连内存里的 AccessStore 单独测。
// 这一份是凭据本身：不带凭据、共享令牌、失效的凭据和跨站。
// 角色 × 接口的范围表、别的项目、公共项目、令牌和平台管理员各在同目录的 access-guard-scope / -public / -account / -admin.test.ts（#1026）。
import { readdirSync, readFileSync } from "node:fs";
import { httpContract } from "@sfly/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_ROUTES, locatorOf, routeKey } from "../src/auth/access-rules.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import {
	BEFORE,
	type Credentials,
	DEFAULT,
	guard,
	login,
	OUTSIDE_PROJECT,
	outcome,
	personal,
	resetAccessGuard,
	route,
	run,
	SYSTEM,
	store,
	token,
	USERS,
	user,
} from "./support/access-guard-harness.js";

describe("契约路由的访问检查", () => {
	beforeEach(resetAccessGuard);

	describe("不带凭据、带共享令牌：401（#494）", () => {
		const shared = { authorization: "Bearer shared-secret" };
		const registerShared = () =>
			store.agentCredentials.set(hashCredential("shared-secret"), {
				kind: "shared",
				projectId: DEFAULT,
				agentName: null,
				user: null,
				revokedAt: null,
			});

		it("不属于项目的接口之外，每个接口不带凭据都是 401，说明写明怎么带上凭据；不读库，不透露路径里的项目、资源存不存在", async () => {
			for (const def of OUTSIDE_PROJECT) {
				const result = await run(def, {});
				expect(result, routeKey(def)).toMatchObject({
					ok: false,
					status: 401,
					code: "unauthorized",
				});
				expect((result as { message: string }).message, routeKey(def)).toMatch(
					/sfly login|只有平台管理员能写/,
				);
			}
			expect(store.reads).toBe(0);
		});

		it("带共享令牌和不带凭据一样：每个接口 401（不是 403），只读一次凭据", async () => {
			registerShared();
			for (const def of OUTSIDE_PROJECT) {
				const before = store.reads;
				const result = await run(def, shared);
				expect(result, routeKey(def)).toMatchObject({
					ok: false,
					status: 401,
					code: "unauthorized",
				});
				// 只读凭据（令牌表、Agent 凭据表），不读资源。
				expect(store.reads - before, routeKey(def)).toBeLessThanOrEqual(2);
			}
		});

		it("公开的接口（system）不要凭据，带什么都不看", async () => {
			registerShared();
			for (const def of SYSTEM) {
				for (const credentials of [{}, shared, { authorization: "Bearer 从没见过的令牌" }]) {
					expect(await run(def, credentials), routeKey(def)).toEqual({ ok: true, access: null });
				}
			}
		});

		it("以旧方式连接的 Agent 还要用的三条通道（归档、上传产物、任务里下载产物）不再放行（#848）：不带凭据、带共享令牌都是 401", async () => {
			registerShared();
			const TASK = "00000000-0000-4000-8000-00000000aaaa";
			const cases = [
				{
					def: route("GET /projects/:project/packages/:name/versions/:version/archive"),
					params: { project: "default", name: "probe", version: "1.0.0" },
				},
				{
					def: route("PUT /tasks/:id/artifacts/*"),
					params: { id: TASK, "*": "report.txt" },
				},
				{
					def: route("GET /tasks/:id/artifacts/*"),
					params: { id: TASK, "*": "report.txt" },
				},
			];
			for (const { def, params } of cases) {
				for (const credentials of [{}, shared]) {
					const result = await guard.check({
						route: def,
						params,
						fetchSite: "same-origin",
						...credentials,
					});
					expect(result, routeKey(def)).toMatchObject({
						ok: false,
						status: 401,
						code: "unauthorized",
					});
				}
			}
		});

		it("账号类接口：登录、初始化、状态不要凭据（带什么都不看）；其余需要登录，不带凭据是 401，不读库", async () => {
			for (const def of httpContract) {
				if (locatorOf(def)?.from !== "account") continue;
				const rule = ACCOUNT_ROUTES[routeKey(def) as keyof typeof ACCOUNT_ROUTES];
				const result = await run(def, {});
				// 登录、初始化、状态、登出、签发个人令牌（请求体里是账号密码，处理函数验证）可以不带凭据。
				if (rule === "anonymous" || rule === "logout" || rule === "login_or_password") {
					expect(result, routeKey(def)).toEqual({ ok: true, access: null });
				} else {
					expect(outcome(result), routeKey(def)).toBe(401);
				}
			}
			expect(store.reads).toBe(0);
		});

		it("共享令牌认得出（登记成默认项目的旧式 Agent 凭据），和不带凭据一样是 401（#494）", async () => {
			store.agentCredentials.set(hashCredential("shared-secret"), {
				kind: "shared",
				projectId: DEFAULT,
				agentName: null,
				user: null,
				revokedAt: null,
			});
			for (const def of OUTSIDE_PROJECT) {
				const result = await run(def, { authorization: "Bearer shared-secret" });
				expect(result, routeKey(def)).toMatchObject({ ok: false, status: 401 });
			}
		});

		it("吊销了的共享令牌是 401：不会退回到「不带凭据」的放行", async () => {
			store.agentCredentials.set(hashCredential("shared-secret"), {
				kind: "shared",
				projectId: DEFAULT,
				agentName: null,
				user: null,
				revokedAt: BEFORE,
			});
			expect(
				outcome(
					await run(route("PUT /tasks/:id/artifacts/*"), { authorization: "Bearer shared-secret" }),
				),
			).toBe(401);
		});

		it("不属于项目的接口不需要凭据：带什么都不看，不读库", async () => {
			for (const def of SYSTEM) {
				for (const credentials of [
					{ authorization: "Bearer 从没见过的令牌" },
					{ cookie: "sfly_login=过期的" },
				]) {
					expect(await run(def, credentials), routeKey(def)).toEqual({ ok: true, access: null });
				}
			}
			expect(store.reads).toBe(0);
			// 对照：同样的凭据请求属于项目的接口，是 401。
			expect(
				outcome(
					await run(route("GET /projects/:project/orchestrations"), {
						authorization: "Bearer 从没见过的令牌",
					}),
				),
			).toBe(401);
		});
	});

	describe("带了失效的凭据：401，不退回到放行", () => {
		const get = route("GET /projects/:project/orchestrations");
		const cases: [string, () => Credentials][] = [
			[
				"库里没有的 Bearer（带不带前缀都一样）",
				() => ({ authorization: "Bearer sfly_pat_unknown" }),
			],
			["库里没有的 Bearer（没有前缀）", () => ({ authorization: "Bearer unknown" })],
			["库里没有的登录 Cookie", () => ({ cookie: "sfly_login=unknown" })],
			["吊销了的个人令牌", () => personal(USERS.editor, { revokedAt: BEFORE })],
			["过期的个人令牌", () => personal(USERS.editor, { expiresAt: BEFORE })],
			["吊销了的项目令牌", () => token({ kind: "project", projectId: DEFAULT, revokedAt: BEFORE })],
			["过期的项目令牌", () => token({ kind: "project", projectId: DEFAULT, expiresAt: BEFORE })],
			["吊销了的任务凭据", () => token({ kind: "task", projectId: DEFAULT, revokedAt: BEFORE })],
			["用户被停用之后的个人令牌", () => personal(user(8, { disabledAt: BEFORE }))],
			["用户被停用之后的登录", () => login(user(9, { disabledAt: BEFORE }))],
			["已注销的登录", () => login(USERS.editor, { revokedAt: BEFORE })],
			["空闲过期的登录", () => login(USERS.editor, { idleExpiresAt: BEFORE })],
		];
		for (const [name, credentials] of cases) {
			it(name, async () => {
				const result = await run(get, credentials());
				expect(result).toMatchObject({ ok: false, status: 401, code: "unauthorized" });
			});
		}

		it("带了 Bearer 就按 Bearer 算：Bearer 无效时，别的有效的 Cookie 不能顶上", async () => {
			const result = await run(get, {
				authorization: "Bearer unknown",
				...login(USERS.editor),
			});
			expect(outcome(result)).toBe(401);
		});

		it("写了 Bearer 就是带了凭据：空的、缺令牌、换了空白字符的都是 401，不会退回到 Cookie 或放行", async () => {
			const { cookie } = login(USERS.editor);
			for (const authorization of [
				"Bearer",
				"Bearer ",
				"Bearer\tunknown",
				"bearer unknown",
				"BEARER   ",
			]) {
				expect(outcome(await run(get, { authorization })), JSON.stringify(authorization)).toBe(401);
				expect(
					outcome(await run(get, { authorization, cookie })),
					JSON.stringify(authorization),
				).toBe(401);
			}
			// 空的登录 Cookie 同样是带了凭据：401。
			expect(outcome(await run(get, { cookie: "sfly_login" }))).toBe(401);
			expect(outcome(await run(get, { cookie: "sfly_login=" }))).toBe(401);
			// 令牌前后的空白不影响（代理加的）。
			const { authorization } = personal(USERS.editor);
			expect(outcome(await run(get, { authorization: `  ${authorization}  ` }))).toBe("ok");
			expect(
				outcome(await run(get, { authorization: authorization.replace("Bearer ", "bearer\t") })),
			).toBe("ok");
		});

		it("不是 Bearer 的 Authorization 写法不是 sfly 的凭据，不认（当作没带，401）；Cookie 里别的名字也不认", async () => {
			expect(await run(get, { authorization: "Basic dXNlcjpwYXNz" })).toMatchObject({
				ok: false,
				status: 401,
			});
			expect(await run(get, { cookie: "other=1; theme=dark" })).toMatchObject({
				ok: false,
				status: 401,
			});
			// 多个 Cookie 里认得出登录的那个。
			const { cookie } = login(USERS.editor);
			expect(outcome(await run(get, { cookie: `theme=dark; ${cookie}; other=1` }))).toBe("ok");
		});

		it("用户被停用或被移出项目：已有的令牌和登录立即失效、失去权限", async () => {
			const { cookie } = login(USERS.editor);
			const bearer = personal(USERS.editor);
			const write = route("POST /projects/:project/orchestrations");
			expect(outcome(await run(write, { cookie }))).toBe("ok");
			expect(outcome(await run(write, bearer))).toBe("ok");

			store.setRole("default", USERS.editor, "read_only");
			expect(outcome(await run(write, { cookie }))).toBe(403);
			expect(outcome(await run(write, bearer))).toBe(403);
			expect(outcome(await run(get, bearer))).toBe("ok");

			store.setRole("default", USERS.editor, undefined);
			expect(outcome(await run(get, { cookie }))).toBe(404);
			expect(outcome(await run(get, bearer))).toBe(404);
		});
	});
});

describe("鉴权模块不依赖 Fastify", () => {
	it("src/auth/ 下的每个文件都不引用 fastify：鉴权可以不起 HTTP 服务单独测试", () => {
		const dir = new URL("../src/auth/", import.meta.url);
		const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
		expect(files).toContain("access-guard.ts");
		for (const file of files) {
			expect(readFileSync(new URL(file, dir), "utf8"), file).not.toMatch(/from ["']fastify["']/);
		}
	});
});
