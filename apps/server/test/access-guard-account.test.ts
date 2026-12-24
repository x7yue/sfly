// 契约路由上的访问检查：登录的空闲期限、个人令牌和项目令牌认哪种凭据、令牌的最后使用时间。
// 共享夹具在 support/access-guard-harness.ts；其余主题见同目录的 access-guard{, -scope, -public, -admin}.test.ts（#1026）。

import { beforeEach, describe, expect, it } from "vitest";
import { LOGIN_ONLY_ROUTES, routeKey } from "../src/auth/access-rules.js";
import type { StoredUser } from "../src/auth/access-store.js";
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
	personal,
	request,
	resetAccessGuard,
	route,
	run,
	store,
	token,
	USERS,
	user,
} from "./support/access-guard-harness.js";

describe("契约路由的访问检查", () => {
	beforeEach(resetAccessGuard);

	describe("登录的空闲期限：用着就顺延，不用就过期（PR #555 的独立审查）", () => {
		const HOUR = 3_600_000;
		const idle = 12 * HOUR;
		const get = () => route("GET /projects/:project/orchestrations");
		const loginFor = (who: StoredUser) =>
			login(who, { idleExpiresAt: new Date(clock.now().getTime() + idle) });

		it("满一分钟之后再用：空闲期限顺延到「现在 + 12 小时」，库里记下最后使用时间，响应重新下发 Cookie（Max-Age 是空闲期限）", async () => {
			const { cookie } = loginFor(USERS.reader);
			clock.advance(60_000);
			const result = await run(get(), { cookie });
			expect(result).toMatchObject({ ok: true });
			expect(store.touches).toEqual([
				{
					id: expect.stringMatching(/^login-/),
					lastUsedAt: clock.now(),
					idleExpiresAt: new Date(clock.now().getTime() + idle),
				},
			]);
			const setCookie = (result as { setCookie?: string }).setCookie ?? "";
			expect(setCookie).toContain(`sfly_login=${cookie.replace("sfly_login=", "")}`);
			expect(setCookie).toContain(`Max-Age=${idle / 1000}`);
			expect(setCookie).toMatch(/HttpOnly/);
		});

		it("一分钟之内再用：不写库，也不重新下发 Cookie；满了一分钟才再写一次", async () => {
			const { cookie } = loginFor(USERS.reader);
			clock.advance(60_000);
			await run(get(), { cookie });
			expect(store.touches).toHaveLength(1);
			clock.advance(59_999);
			const soon = await run(get(), { cookie });
			expect(store.touches).toHaveLength(1);
			expect((soon as { setCookie?: string }).setCookie).toBeUndefined();
			clock.advance(1);
			const again = await run(get(), { cookie });
			expect(store.touches).toHaveLength(2);
			expect((again as { setCookie?: string }).setCookie).toContain("Max-Age=");
			// 刚用过一次，不到一分钟：登录没有因为期间有人用着就一直写。
			expect(store.touches[1]?.idleExpiresAt).toEqual(new Date(clock.now().getTime() + idle));
		});

		it("用着就一直有效：每隔不到空闲期限用一次，几天之后仍然有效", async () => {
			const { cookie } = loginFor(USERS.reader);
			for (let i = 0; i < 10; i++) {
				clock.advance(idle - HOUR);
				expect(outcome(await run(get(), { cookie })), `第 ${i + 1} 次`).toBe("ok");
			}
		});

		it("过了空闲期限没人用：被拒绝（401），并让浏览器删掉这个 Cookie；到点的那一刻也算过期", async () => {
			const { cookie } = loginFor(USERS.reader);
			clock.advance(idle - 1);
			expect(outcome(await run(get(), { cookie }))).toBe("ok");
			// 上面用过一次，期限顺延了；再不用，过一个空闲期限就失效。
			clock.advance(idle);
			const expired = await run(get(), { cookie });
			expect(outcome(expired)).toBe(401);
			const setCookie = (expired as { setCookie?: string }).setCookie ?? "";
			expect(setCookie).toContain("Max-Age=0");
			expect(setCookie).toMatch(/sfly_login=;/);
		});
	});

	describe("个人令牌的接口认哪种凭据（ADR 0029「凭据」的表）", () => {
		const list = route("GET /account/tokens");
		const issue = route("POST /account/tokens");
		const revoke = route("DELETE /account/tokens/:id");
		const projectToken = () =>
			token({ kind: "project", projectId: DEFAULT, scopes: ["read", "run"] });

		it("列出自己的令牌、吊销令牌：登录和个人令牌都认；项目令牌、共享令牌是 403；不带凭据是 401；失效的是 401", async () => {
			for (const def of [list, revoke]) {
				expect(outcome(await run(def, login(USERS.reader))), routeKey(def)).toBe("ok");
				expect(outcome(await run(def, personal(USERS.reader))), routeKey(def)).toBe("ok");
				expect(outcome(await run(def, projectToken())), routeKey(def)).toBe(403);
				expect(outcome(await run(def, {})), routeKey(def)).toBe(401);
				expect(
					outcome(await run(def, personal(USERS.reader, { revokedAt: BEFORE }))),
					routeKey(def),
				).toBe(401);
				expect(
					outcome(await run(def, personal(USERS.reader, { expiresAt: BEFORE }))),
					routeKey(def),
				).toBe(401);
				// 停用的用户的令牌失效；吊销自己的凭据的接口例外（REVOKE_OWN_ROUTES）：停用期间也认他自己的登录和个人令牌。
				const disabled = user(50, { disabledAt: BEFORE });
				const refusedWhenDisabled = def === revoke ? "ok" : 401;
				// 停用的用户的个人令牌：只有吊销它自己通过（路径里的 ID 是它自己的），吊销别的令牌、别的接口一律 401。
				const own = personal(disabled);
				const ownId = [...store.tokens.values()].at(-1)?.id ?? "";
				expect(
					outcome(
						await guard.check(request(def, own, "default", def === revoke ? { id: ownId } : {})),
					),
					routeKey(def),
				).toBe(refusedWhenDisabled);
				expect(outcome(await run(def, personal(disabled))), `${routeKey(def)}（别的令牌）`).toBe(
					401,
				);
				expect(outcome(await run(def, login(disabled))), routeKey(def)).toBe(refusedWhenDisabled);
			}
		});

		it("通过时身份里带着用户和令牌的 ID：处理函数据此判断「个人令牌只能吊销它自己」", async () => {
			const bearer = personal(USERS.reader, { name: "我的" });
			const result = await run(revoke, bearer);
			expect(result).toMatchObject({
				ok: true,
				access: {
					credential: "personal",
					userId: USERS.reader.id,
					tokenName: "我的",
					tokenId: expect.stringMatching(/^token-/),
					loginId: null,
					project: null,
				},
			});
			const viaLogin = await run(revoke, login(USERS.reader));
			expect(viaLogin).toMatchObject({
				ok: true,
				access: { credential: "login", tokenId: null, loginId: expect.stringMatching(/^login-/) },
			});
		});

		it("签发个人令牌：登录认；不带凭据放行（请求体里是账号密码，处理函数验证）；任何令牌都是 403：令牌不能签发令牌", async () => {
			expect(outcome(await run(issue, login(USERS.reader)))).toBe("ok");
			expect(await run(issue, {})).toEqual({ ok: true, access: null });
			for (const credentials of [personal(USERS.boss), projectToken()]) {
				expect(outcome(await run(issue, credentials))).toBe(403);
			}
			// 失效的令牌是 401，不是放行也不是 403。
			expect(outcome(await run(issue, personal(USERS.boss, { revokedAt: BEFORE })))).toBe(401);
			// 过期的登录 Cookie 是 401。
			expect(outcome(await run(issue, login(USERS.reader, { idleExpiresAt: BEFORE })))).toBe(401);
		});

		it("个人令牌不能用在只认登录的账号接口上：改密码、当前用户、账号偏好、注销全部登录都是 403", async () => {
			for (const key of [
				"POST /auth/password",
				"GET /auth/me",
				"GET /auth/me/preferences",
				"PUT /auth/me/preferences",
				"POST /auth/logout-all",
			]) {
				expect(outcome(await run(route(key), personal(USERS.boss))), key).toBe(403);
			}
		});

		it("已注销或空闲期限已到的登录，在吊销自己的凭据的三个接口上仍然无效：停用或没停用都一样（401；登出没有身份，没有登录可注销）", async () => {
			for (const who of [USERS.editor, user(52, { disabledAt: BEFORE })]) {
				for (const extra of [{ revokedAt: BEFORE }, { idleExpiresAt: BEFORE }]) {
					for (const key of ["POST /auth/logout-all", "DELETE /account/tokens/:id"]) {
						expect(outcome(await run(route(key), login(who, extra))), `${who.id} ${key}`).toBe(401);
					}
					const out = await run(route("POST /auth/logout"), login(who, extra));
					expect(outcome(out)).toBe("ok");
					expect((out as { access: unknown }).access).toBeNull();
				}
			}
		});

		it("停用的用户：登出、注销全部登录认他自己的登录（身份里有登录的 ID，处理函数据此注销）；别的账号接口照旧 401；个人令牌在注销全部登录上是 401（只有吊销它自己通过）", async () => {
			const disabled = user(51, { disabledAt: BEFORE });
			for (const key of ["POST /auth/logout", "POST /auth/logout-all"]) {
				const result = await run(route(key), login(disabled));
				expect(outcome(result), key).toBe("ok");
				expect(result, key).toMatchObject({
					access: { credential: "login", userId: disabled.id },
				});
			}
			for (const key of [
				"GET /auth/me",
				"GET /auth/me/preferences",
				"PUT /auth/me/preferences",
				"POST /auth/password",
				"GET /account/tokens",
				"POST /account/tokens",
			]) {
				expect(outcome(await run(route(key), login(disabled))), key).toBe(401);
			}
			expect(
				outcome(await run(route("POST /auth/logout-all"), personal(disabled))),
				"个人令牌",
			).toBe(401);
		});

		it("登出什么凭据都不拒绝（幂等，总是清 Cookie），但令牌登不了出：带令牌的登出没有身份，不注销任何登录", async () => {
			const result = await run(route("POST /auth/logout"), personal(USERS.boss));
			expect(outcome(result)).toBe("ok");
			expect((result as { access: unknown }).access).toBeNull();
		});
	});

	describe("项目令牌的签发只认登录", () => {
		const issue = route("POST /projects/:project/tokens");
		const listTokens = route("GET /projects/:project/tokens");
		const revoke = route("DELETE /projects/:project/tokens/:id");

		it("项目管理员用登录签发通过；个人令牌（哪怕带管理范围）、项目令牌都是 403；列出和吊销令牌可以用带管理范围的个人令牌", async () => {
			expect(outcome(await run(issue, login(USERS.boss)))).toBe("ok");
			const withManage = personal(USERS.boss, { scopes: ["read", "manage"] });
			expect(outcome(await run(issue, withManage))).toBe(403);
			expect((await run(issue, withManage)) as { message: string }).toMatchObject({
				message: LOGIN_ONLY_ROUTES["POST /projects/:project/tokens"],
			});
			// 令牌可以吊销、列出令牌：那只会收窄权限。
			expect(outcome(await run(listTokens, withManage))).toBe("ok");
			expect(outcome(await run(revoke, withManage))).toBe("ok");
			// 没有「管理」范围：403（缺范围）。
			expect(outcome(await run(listTokens, personal(USERS.boss, { scopes: ["read"] })))).toBe(403);
			// 项目令牌没有管理：列出、吊销、签发都是 403。
			const projectScoped = token({ kind: "project", projectId: DEFAULT, scopes: [...SCOPES] });
			for (const def of [issue, listTokens, revoke]) {
				expect(outcome(await run(def, projectScoped)), routeKey(def)).toBe(403);
			}
		});

		it("编辑者、只读不能列出、签发、吊销（管理范围）；别的项目的管理员是 404", async () => {
			for (const who of [USERS.reader, USERS.editor]) {
				for (const def of [issue, listTokens, revoke]) {
					expect(outcome(await run(def, login(who))), routeKey(def)).toBe(403);
				}
			}
			for (const def of [issue, listTokens, revoke]) {
				expect(outcome(await run(def, login(USERS.outsider))), routeKey(def)).toBe(404);
			}
		});

		it("路径里的项目写得不对、项目不存在：404；限定在别的项目的令牌：404", async () => {
			const at = (project: string, credentials: Credentials) =>
				guard.check({
					...request(listTokens, credentials),
					params: { project },
				});
			for (const project of ["Bad_Project", "-x", "", "no-such-project"]) {
				expect(outcome(await at(project, login(USERS.boss))), JSON.stringify(project)).toBe(404);
			}
			const limited = personal(USERS.boss, { projectId: ALPHA });
			expect(outcome(await at("default", limited))).toBe(404);
		});
	});

	describe("令牌的最后使用时间：按令牌节流，一分钟最多写一次", () => {
		it("第一次使用写；一分钟内不再写；满一分钟再写；失效的令牌不写；登录不走这条", async () => {
			const bearer = personal(USERS.boss);
			const get = route("GET /projects/:project/orchestrations");
			expect(outcome(await run(get, bearer))).toBe("ok");
			expect(store.tokenTouches).toHaveLength(1);
			clock.advance(59_999);
			await run(get, bearer);
			expect(store.tokenTouches).toHaveLength(1);
			clock.advance(1);
			await run(get, bearer);
			expect(store.tokenTouches).toHaveLength(2);
			expect(store.tokenTouches[1]?.at).toEqual(clock.now());
			// 失效的令牌：401，不写。
			const revoked = personal(USERS.boss, { revokedAt: BEFORE });
			clock.advance(600_000);
			expect(outcome(await run(get, revoked))).toBe(401);
			expect(store.tokenTouches).toHaveLength(2);
			// 登录有自己的续期，不记令牌的使用时间。
			await run(get, login(USERS.boss));
			expect(store.tokenTouches).toHaveLength(2);
		});

		it("不带凭据的请求不读库、不写（路径里没有项目的接口；带项目的只核对一次项目存在，见上面「照旧放行」）", async () => {
			await run(route("GET /orchestrations/:id"), {});
			expect(store.reads).toBe(0);
			expect(store.tokenTouches).toEqual([]);
		});
	});
});
