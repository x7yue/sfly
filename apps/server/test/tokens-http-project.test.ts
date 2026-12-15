// 项目令牌经 HTTP（ADR 0029「凭据」，规格 #491）：管理范围、不能带管理、只认人签发、限定项目的令牌看不到别的项目。
// 个人令牌（签发、范围、过期吊销、原值不在库里和日志里、吊销关事件流）在同目录的 tokens-http.test.ts（#1026）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACCESS_NOT_FOUND_MESSAGE } from "../src/auth/access-guard.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { bearer } from "./support/credentials.js";
import type { Issued } from "./support/tokens-http-harness.js";
import {
	accounts,
	adminCookie,
	call,
	clock,
	closeTokensHttp,
	DAY,
	db,
	errorOf,
	login,
	PASSWORD,
	personalOk,
	projectOk,
	resetTokensHttp,
	row,
	scenario,
	user,
	withCookie,
} from "./support/tokens-http-harness.js";

describe("令牌", () => {
	beforeEach(resetTokensHttp);
	afterEach(closeTokensHttp);

	// ---- 项目令牌

	describe("项目令牌", () => {
		it("项目管理员用 Cookie 签发：原值带 sfly_prj_ 前缀、范围必须写；带着它按范围请求，没有用户", async () => {
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const issued = await projectOk(cookie, "default", {
				name: "ci",
				scopes: ["read", "run"],
				expires_in_days: 90,
			});
			expect(issued.token).toMatch(/^sfly_prj_[0-9a-f]{48}$/);
			expect(issued).toMatchObject({
				kind: "project",
				project: "default",
				scopes: ["read", "run"],
				current: false,
			});
			const stored = await row("select * from api_tokens where id = $1", [issued.id]);
			expect(stored).toMatchObject({ kind: "project", project_id: "default", user_id: null });
			expect(stored.token_hash).toBe(hashCredential(issued.token));
			expect(JSON.stringify(stored)).not.toContain(issued.token);
			expect(
				(await call(bearer(issued.token), "GET", "/projects/default/orchestrations")).status,
			).toBe(200);
			// 范围必须写。
			expect(
				(await call(withCookie(cookie), "POST", "/projects/default/tokens", { name: "x" })).status,
			).toBe(400);
		});

		it("项目令牌自己不能带「管理」范围：签发时拒绝（400 manage_scope_not_allowed），库里没有", async () => {
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const res = await call(withCookie(cookie), "POST", "/projects/default/tokens", {
				name: "想管理",
				scopes: ["read", "manage"],
			});
			expect(res.status).toBe(400);
			expect(await errorOf(res)).toMatchObject({ code: "manage_scope_not_allowed" });
			expect((await row("select count(*)::int as n from api_tokens")).n).toBe(0);
			// 平台管理员也一样。
			const admin = await call(withCookie(adminCookie), "POST", "/projects/default/tokens", {
				name: "想管理",
				scopes: ["manage"],
			});
			expect(admin.status).toBe(400);
		});

		it("要「管理」范围：只读、编辑者列出、签发、吊销都是 403；项目令牌自己没有管理，不能管理项目令牌", async () => {
			const reader = await user("reader");
			await accounts.member("default", reader, "read_only");
			const editor = await user("editor1");
			await accounts.member("default", editor, "editor");
			const admin = await user("alice");
			await accounts.member("default", admin, "project_admin");
			const made = await projectOk(await login("alice", PASSWORD), "default", {
				name: "ci",
				scopes: ["read"],
			});
			for (const name of ["reader", "editor1"]) {
				const cookie = await login(name, PASSWORD);
				const list = await call(withCookie(cookie), "GET", "/projects/default/tokens");
				expect(list.status, `${name} 列出`).toBe(403);
				expect((await errorOf(list)).message).toContain("管理");
				const issue = await call(withCookie(cookie), "POST", "/projects/default/tokens", {
					name: "x",
					scopes: ["read"],
				});
				expect(issue.status, `${name} 签发`).toBe(403);
				const revoke = await call(
					withCookie(cookie),
					"DELETE",
					`/projects/default/tokens/${made.id}`,
				);
				expect(revoke.status, `${name} 吊销`).toBe(403);
			}
			// 项目令牌没有管理范围：不能列出、不能吊销。
			expect((await call(bearer(made.token), "GET", "/projects/default/tokens")).status).toBe(403);
			expect(
				(await call(bearer(made.token), "DELETE", `/projects/default/tokens/${made.id}`)).status,
			).toBe(403);
			// 没被吊销。
			expect(
				(await call(bearer(made.token), "GET", "/projects/default/orchestrations")).status,
			).toBe(200);
		});

		it("令牌不能签发令牌：带「管理」范围的个人令牌可以列出和吊销项目令牌，但不能签发（403）", async () => {
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const made = await projectOk(cookie, "default", { name: "ci", scopes: ["read"] });
			const personalToken = (await personalOk(cookie, { name: "我的", scopes: ["read", "manage"] }))
				.token;
			const issue = await call(bearer(personalToken), "POST", "/projects/default/tokens", {
				name: "套娃",
				scopes: ["read"],
			});
			expect(issue.status).toBe(403);
			expect(await errorOf(issue)).toMatchObject({ code: "forbidden" });
			expect(
				(await row("select count(*)::int as n from api_tokens where kind = 'project'")).n,
			).toBe(1);
			const list = await call(bearer(personalToken), "GET", "/projects/default/tokens");
			expect(list.status).toBe(200);
			expect(((await list.json()) as { tokens: Issued[] }).tokens.map((t) => t.id)).toEqual([
				made.id,
			]);
			const revoked = await call(
				bearer(personalToken),
				"DELETE",
				`/projects/default/tokens/${made.id}`,
			);
			expect(revoked.status).toBe(204);
			expect(
				(await call(bearer(made.token), "GET", "/projects/default/orchestrations")).status,
			).toBe(401);
		});

		it("范围按签发的写：只读范围的项目令牌触发运行被拒绝，有「运行」范围的通过检查", async () => {
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const target = await scenario();
			const readOnly = await projectOk(cookie, "default", { name: "读", scopes: ["read"] });
			const runner = await projectOk(cookie, "default", { name: "跑", scopes: ["read", "run"] });
			const trigger = (token: string) =>
				call(bearer(token), "POST", `/orchestrations/${target}/runs`, { params: {} });
			const refused = await trigger(readOnly.token);
			expect(refused.status).toBe(403);
			expect((await errorOf(refused)).message).toContain("运行");
			expect((await trigger(runner.token)).status).not.toBe(403);
			// 没有「编辑」范围：不能新建场景。
			const create = await call(bearer(runner.token), "POST", "/projects/default/orchestrations", {
				name: "x",
			});
			expect(create.status).toBe(403);
		});

		it("吊销、过期立即 401；再吊销是 204；令牌 ID 属于别的项目是 404，没有被吊销", async () => {
			await accounts.project("alpha");
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			await accounts.member("alpha", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const inDefault = await projectOk(cookie, "default", { name: "ci", scopes: ["read"] });
			const inAlpha = await projectOk(cookie, "alpha", { name: "ci", scopes: ["read"] });
			const short = await projectOk(cookie, "default", {
				name: "short",
				scopes: ["read"],
				expires_in_days: 1,
			});
			const use = (token: string) => call(bearer(token), "GET", "/projects/default/orchestrations");
			expect((await use(inDefault.token)).status).toBe(200);
			const revoke = (project: string, tokenId: string) =>
				call(withCookie(cookie), "DELETE", `/projects/${project}/tokens/${tokenId}`);
			// 令牌 ID 在别的项目里：404，说法和不存在一样，没有被吊销。
			const wrongProject = await revoke("default", inAlpha.id);
			expect(wrongProject.status).toBe(404);
			expect(
				(await row("select revoked_at from api_tokens where id = $1", [inAlpha.id])).revoked_at,
			).toBeNull();
			expect((await revoke("default", "00000000-0000-4000-8000-000000000000")).status).toBe(404);
			// 吊销：立即 401；再吊销是 204。
			expect((await revoke("default", inDefault.id)).status).toBe(204);
			expect((await use(inDefault.token)).status).toBe(401);
			expect((await revoke("default", inDefault.id)).status).toBe(204);
			// 过期：到点立即 401。
			expect((await use(short.token)).status).toBe(200);
			clock.advance(DAY);
			expect((await use(short.token)).status).toBe(401);
			// 列出里带状态（推进了一天，登录的空闲期限过了，重新登录）。
			const fresh = await login("alice", PASSWORD);
			const { tokens } = (await (
				await call(withCookie(fresh), "GET", "/projects/default/tokens")
			).json()) as { tokens: Issued[] };
			expect(tokens.map((t) => [t.name, t.revoked_at !== null]).sort()).toEqual([
				["ci", true],
				["short", false],
			]);
			expect(tokens.find((t) => t.name === "short")?.expires_at).not.toBeNull();
		});

		it("限定了项目的令牌看不到别的项目：个人令牌限定在 alpha、alpha 的项目令牌，请求默认项目的资源和令牌接口都是 404", async () => {
			await accounts.project("alpha");
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			await accounts.member("alpha", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const target = await scenario();
			const limited = await personalOk(cookie, { name: "alpha 的", project: "alpha" });
			const inAlpha = await projectOk(cookie, "alpha", {
				name: "alpha 的",
				scopes: ["read", "run"],
			});
			const defaultToken = await projectOk(cookie, "default", { name: "d", scopes: ["read"] });
			for (const token of [limited.token, inAlpha.token]) {
				for (const [method, path, body] of [
					["GET", "/projects/default/orchestrations", undefined],
					["GET", `/orchestrations/${target}`, undefined],
					["POST", `/orchestrations/${target}/runs`, { params: {} }],
					["POST", "/projects/default/orchestrations", { name: "越界" }],
					["GET", "/projects/default/tokens", undefined],
					["DELETE", `/projects/default/tokens/${defaultToken.id}`, undefined],
				] as const) {
					const res = await call(bearer(token), method, path, body);
					expect(res.status, `${method} ${path}`).toBe(404);
					expect(await errorOf(res)).toMatchObject({ message: ACCESS_NOT_FOUND_MESSAGE });
				}
			}
			// 没有被动过：默认项目的令牌还有效，场景没有多出来。
			expect(
				(await call(bearer(defaultToken.token), "GET", "/projects/default/orchestrations")).status,
			).toBe(200);
			expect(
				(await row("select revoked_at from api_tokens where id = $1", [defaultToken.id]))
					.revoked_at,
			).toBeNull();
			expect((await row("select count(*)::int as n from orchestrations")).n).toBe(1);
		});

		it("别的项目的管理员：项目甲的管理员签发、列出、吊销项目乙的令牌是 404；平台管理员不是成员也行，并留下记录", async () => {
			await accounts.project("alpha");
			await accounts.project("beta");
			const alice = await user("alice");
			await accounts.member("alpha", alice, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const betaToken = await projectOk(adminCookie, "beta", { name: "b", scopes: ["read"] });
			for (const [method, path, body] of [
				["GET", "/projects/beta/tokens", undefined],
				["POST", "/projects/beta/tokens", { name: "越界", scopes: ["read"] }],
				["DELETE", `/projects/beta/tokens/${betaToken.id}`, undefined],
				["GET", "/projects/no-such-project/tokens", undefined],
				["POST", "/projects/no-such-project/tokens", { name: "x", scopes: ["read"] }],
			] as const) {
				const res = await call(withCookie(cookie), method, path, body);
				expect(res.status, `${method} ${path}`).toBe(404);
				expect(await errorOf(res)).toMatchObject({ message: ACCESS_NOT_FOUND_MESSAGE });
			}
			// 项目标识写法不对：404，不是 500。
			expect((await call(withCookie(cookie), "GET", "/projects/Not_A_Project/tokens")).status).toBe(
				404,
			);
			expect(
				(await row("select revoked_at from api_tokens where id = $1", [betaToken.id])).revoked_at,
			).toBeNull();
			// 平台管理员在不是成员的项目 beta 里签发：写操作留记录（谁、哪个接口、作用在哪个资源上）。
			const actions = await db.query(
				"select project_id, route, resource_kind, resource_id from platform_admin_actions order by at",
			);
			expect(actions.rows).toEqual([
				{
					project_id: "beta",
					route: "POST /projects/:project/tokens",
					resource_kind: "project",
					resource_id: "beta",
				},
			]);
		});

		it("两个项目各有各的令牌：列出只列这个项目的", async () => {
			await accounts.project("alpha");
			const id = await user("alice");
			await accounts.member("default", id, "project_admin");
			await accounts.member("alpha", id, "project_admin");
			const cookie = await login("alice", PASSWORD);
			const a = await projectOk(cookie, "default", { name: "d", scopes: ["read"] });
			const b = await projectOk(cookie, "alpha", { name: "a", scopes: ["read"] });
			const list = async (project: string) =>
				(
					(await (await call(withCookie(cookie), "GET", `/projects/${project}/tokens`)).json()) as {
						tokens: Issued[];
					}
				).tokens.map((t) => t.id);
			expect(await list("default")).toEqual([a.id]);
			expect(await list("alpha")).toEqual([b.id]);
			// 同名在不同项目里不冲突；同一个项目里冲突。
			expect(
				(
					await call(withCookie(cookie), "POST", "/projects/alpha/tokens", {
						name: "a",
						scopes: ["read"],
					})
				).status,
			).toBe(409);
			expect(
				(
					await call(withCookie(cookie), "POST", "/projects/alpha/tokens", {
						name: "d",
						scopes: ["read"],
					})
				).status,
			).toBe(201);
		});
	});
});
