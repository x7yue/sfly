// 登录用户的账号偏好读写接口（#1424，D-02）：真实控制面与 PostgreSQL。
// 覆盖鉴权边界（与 GET /auth/me 一致）、5 套合法主题持久化、未知值与库内脏值规范化回落、
// 多用户隔离、空对象不覆盖已存偏好、严格请求体校验（400）。
import { DEFAULT_THEME_PREFERENCE, THEME_PREFERENCES } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeThemePreference, normalizeUserPreferences } from "../src/auth/accounts.js";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const ADMIN = { loginName: "root", password: "admin-password-1", displayName: "管理员" };
const JSON_HEADERS = { "content-type": "application/json" };
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const CROSS_SITE = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" };

async function login(cp: TestControlPlane, loginName: string, password: string): Promise<string> {
	const res = await cp.fetch("/auth/login", {
		method: "POST",
		headers: JSON_HEADERS,
		body: JSON.stringify({ login_name: loginName, password }),
	});
	expect(res.status).toBe(200);
	const setCookie = res.headers.get("set-cookie") ?? "";
	const value = /sfly_login=([^;]*)/.exec(setCookie)?.[1] ?? "";
	expect(value).not.toBe("");
	return value;
}

describe("账号偏好规范化纯函数", () => {
	it("仅保留 5 个合法主题，其余值一律回落默认 zinc", () => {
		for (const theme of THEME_PREFERENCES) {
			expect(normalizeThemePreference(theme)).toBe(theme);
			expect(normalizeUserPreferences({ theme })).toEqual({ theme });
		}
		for (const bad of ["", "unknown", "IRIS", "zinc ", null, undefined, 123, true, {}, []]) {
			expect(normalizeThemePreference(bad), JSON.stringify(bad)).toBe(DEFAULT_THEME_PREFERENCE);
			expect(normalizeUserPreferences({ theme: bad }), JSON.stringify(bad)).toEqual({
				theme: DEFAULT_THEME_PREFERENCE,
			});
		}
		for (const badRow of [null, undefined, "iris", 42, [], { other: "iris" }]) {
			expect(normalizeUserPreferences(badRow), JSON.stringify(badRow)).toEqual({
				theme: DEFAULT_THEME_PREFERENCE,
			});
		}
	});
});

describe("账号偏好接口 GET/PUT /auth/me/preferences", () => {
	let cp: TestControlPlane;
	let adminCookie: string;
	let db: pg.Client;

	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false, initialAdmin: ADMIN });
		adminCookie = await login(cp, ADMIN.loginName, ADMIN.password);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
	});

	afterAll(async () => {
		await db.end();
		await cp.close();
	});

	const createUser = async (loginName: string, password = "user-password-1") => {
		const res = await cp.fetch("/users", {
			method: "POST",
			headers: { ...loginCookie(adminCookie), ...JSON_HEADERS },
			body: JSON.stringify({ login_name: loginName, display_name: loginName, password }),
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as { id: string };
		const cookie = await login(cp, loginName, password);
		return { id: body.id, cookie };
	};

	const getPrefs = (cookie: string, extraHeaders: Record<string, string> = {}) =>
		cp.fetch("/auth/me/preferences", {
			method: "GET",
			headers: { ...loginCookie(cookie), ...extraHeaders },
		});

	const putPrefs = (cookie: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
		cp.fetch("/auth/me/preferences", {
			method: "PUT",
			headers: { ...loginCookie(cookie), ...JSON_HEADERS, ...extraHeaders },
			body: JSON.stringify(body),
		});

	const rawDbPrefs = async (userId: string) =>
		(await db.query("select preferences from users where id = $1", [userId])).rows[0]
			?.preferences as unknown;

	it("未登录 GET/PUT 返回 401；鉴权边界与 GET /auth/me 一致（个人令牌 403、登出与停用用户 401、跨站写 401）", async () => {
		expect((await cp.fetch("/auth/me/preferences", { method: "GET" })).status).toBe(401);
		expect(
			(
				await cp.fetch("/auth/me/preferences", {
					method: "PUT",
					headers: { ...JSON_HEADERS, ...SAME_ORIGIN },
					body: JSON.stringify({ theme: "iris" }),
				})
			).status,
		).toBe(401);

		const user = await createUser("pref_auth");
		const accounts = new TestAccounts(cp.database.url);
		try {
			const token = await accounts.personalToken(user.id);
			const getWithToken = await cp.fetch("/auth/me/preferences", {
				method: "GET",
				headers: bearer(token),
			});
			expect(getWithToken.status).toBe(403);
			const putWithToken = await cp.fetch("/auth/me/preferences", {
				method: "PUT",
				headers: { ...bearer(token), ...JSON_HEADERS },
				body: JSON.stringify({ theme: "iris" }),
			});
			expect(putWithToken.status).toBe(403);
		} finally {
			await accounts.close();
		}

		// 跨站 PUT 被当作未登录（401），不改库。
		expect((await putPrefs(user.cookie, { theme: "iris" })).status).toBe(200);
		const crossPut = await cp.fetch("/auth/me/preferences", {
			method: "PUT",
			headers: { cookie: `sfly_login=${user.cookie}`, ...JSON_HEADERS, ...CROSS_SITE },
			body: JSON.stringify({ theme: "ember" }),
		});
		expect(crossPut.status).toBe(401);
		expect(await (await getPrefs(user.cookie)).json()).toEqual({ theme: "iris" });

		// 停用后 GET/PUT 均 401（与 GET /auth/me 一致）。
		expect(
			(
				await cp.fetch(`/users/${user.id}/disable`, {
					method: "POST",
					headers: loginCookie(adminCookie),
				})
			).status,
		).toBe(200);
		expect((await getPrefs(user.cookie)).status).toBe(401);
		expect((await putPrefs(user.cookie, { theme: "aurora" })).status).toBe(401);

		// 启用后恢复可用，登出后原 Cookie 立即 401。
		expect(
			(
				await cp.fetch(`/users/${user.id}/enable`, {
					method: "POST",
					headers: loginCookie(adminCookie),
				})
			).status,
		).toBe(200);
		expect((await getPrefs(user.cookie)).status).toBe(200);
		expect(
			(await cp.fetch("/auth/logout", { method: "POST", headers: loginCookie(user.cookie) }))
				.status,
		).toBe(204);
		expect((await getPrefs(user.cookie)).status).toBe(401);
		expect((await putPrefs(user.cookie, { theme: "lime" })).status).toBe(401);
	});

	it("首次读取返回默认 zinc；5 个合法主题写入后持久读回", async () => {
		const user = await createUser("pref_themes");
		const initial = await getPrefs(user.cookie);
		expect(initial.status).toBe(200);
		expect(await initial.json()).toEqual({ theme: "zinc" });

		for (const theme of THEME_PREFERENCES) {
			const updated = await putPrefs(user.cookie, { theme });
			expect(updated.status, theme).toBe(200);
			expect(await updated.json(), theme).toEqual({ theme });

			const readBack = await getPrefs(user.cookie);
			expect(readBack.status, theme).toBe(200);
			expect(await readBack.json(), theme).toEqual({ theme });
			expect(await rawDbPrefs(user.id), theme).toEqual({ theme });
		}
	});

	it("未知字符串写入不落脏值并规范化回落 zinc；库里注入非法 preferences 时 GET 也安全回落 zinc", async () => {
		const user = await createUser("pref_normalize");
		expect((await putPrefs(user.cookie, { theme: "aurora" })).status).toBe(200);

		for (const unknownTheme of ["neon", "", "IRIS", "zinc-dark"]) {
			const res = await putPrefs(user.cookie, { theme: unknownTheme });
			expect(res.status, unknownTheme).toBe(200);
			expect(await res.json(), unknownTheme).toEqual({ theme: "zinc" });
			// 库里绝不写脏值，始终是规范化后的 zinc。
			expect(await rawDbPrefs(user.id), unknownTheme).toEqual({ theme: "zinc" });
		}

		// 直接向数据库写入各种非法 JSON，GET 必须安全回落 zinc。
		for (const dirty of [
			'{"theme":"bogus"}',
			'{"theme":123}',
			'{"theme":null}',
			'{"other":"iris"}',
			'["iris"]',
			'"iris"',
		]) {
			await db.query("update users set preferences = $1::jsonb where id = $2", [dirty, user.id]);
			const res = await getPrefs(user.cookie);
			expect(res.status, dirty).toBe(200);
			expect(await res.json(), dirty).toEqual({ theme: "zinc" });
		}
	});

	it("两名用户各自读写互不串号", async () => {
		const alice = await createUser("pref_alice");
		const bob = await createUser("pref_bob");

		expect((await putPrefs(alice.cookie, { theme: "iris" })).status).toBe(200);
		expect((await putPrefs(bob.cookie, { theme: "ember" })).status).toBe(200);

		expect(await (await getPrefs(alice.cookie)).json()).toEqual({ theme: "iris" });
		expect(await (await getPrefs(bob.cookie)).json()).toEqual({ theme: "ember" });

		expect((await putPrefs(alice.cookie, { theme: "lime" })).status).toBe(200);
		expect(await (await getPrefs(alice.cookie)).json()).toEqual({ theme: "lime" });
		expect(await (await getPrefs(bob.cookie)).json()).toEqual({ theme: "ember" });
	});

	it("PUT {} 不覆盖已保存的合法主题；非法字段（多余键、超长字符串、非字符串）返回 400", async () => {
		const user = await createUser("pref_strict");
		expect((await putPrefs(user.cookie, { theme: "aurora" })).status).toBe(200);

		const emptyPut = await putPrefs(user.cookie, {});
		expect(emptyPut.status).toBe(200);
		expect(await emptyPut.json()).toEqual({ theme: "aurora" });
		expect(await rawDbPrefs(user.id)).toEqual({ theme: "aurora" });

		for (const invalid of [
			{ theme: "iris", extra: true },
			{ unknown_key: "value" },
			{ theme: "a".repeat(65) },
			{ theme: 123 },
			{ theme: null },
			{ theme: ["iris"] },
			{ theme: { value: "iris" } },
		]) {
			const res = await putPrefs(user.cookie, invalid);
			expect(res.status, JSON.stringify(invalid)).toBe(400);
		}
		// 非法请求没有改写已存偏好。
		expect(await (await getPrefs(user.cookie)).json()).toEqual({ theme: "aurora" });
	});

	it("PUT 更新 theme 时保留 users.preferences 中已有的其他偏好字段，响应仍只返回规范化后的 { theme }", async () => {
		const user = await createUser("pref_preserve_keys");
		await db.query("update users set preferences = $1::jsonb where id = $2", [
			JSON.stringify({ theme: "iris", future_flag: true, layout: { density: "compact" } }),
			user.id,
		]);

		const res = await putPrefs(user.cookie, { theme: "ember" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ theme: "ember" });
		expect(await rawDbPrefs(user.id)).toEqual({
			theme: "ember",
			future_flag: true,
			layout: { density: "compact" },
		});
	});
});
