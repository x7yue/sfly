// 访问检查经 HTTP 的第二个文件（#1026）：平台管理员写记录的结果、成员角色和请求里的怪值，
// 以及路径里的 ID 不是 UUID 时每种凭据都得到 404 或 403、不会是 500（真库）。
// 带凭据的请求本身在同目录的 access-http.test.ts；凭据生命周期与过渡窗口在 access-http-credentials.test.ts。

import { httpContract } from "@sfly/schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { locatorOf, routeKey } from "../src/auth/access-rules.js";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import type { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("平台管理员的写记录：结果、成员角色和请求里的怪值", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	let token: string;
	let admin: string;

	beforeEach(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false });
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		admin = await accounts.user("root", { admin: true });
		token = await accounts.personalToken(admin, { name: "运维" });
	});
	afterEach(async () => {
		await db.end();
		await accounts.close();
		await cp.close();
	});

	const call = (method: string, path: string, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: {
				...bearer(token),
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const records = async () =>
		(
			await db.query(
				"select route, resource_id, status, member_role from platform_admin_actions order by at, id",
			)
		).rows as {
			route: string;
			resource_id: string | null;
			status: number | null;
			member_role: string | null;
		}[];

	it("路径参数含 NUL：带凭据的是 404，不是 500，也不留记录（NUL 存不进 PostgreSQL 的文本）；不带凭据的 401", async () => {
		for (const path of [
			"/projects/default/feishu-bots/%00x",
			"/projects/default/feishu-bots/a%00",
			"/projects/default/feishu-bots/%00",
		]) {
			const withToken = await call("DELETE", path);
			const anonymous = await cp.fetch(path, { method: "DELETE" });
			expect(withToken.status, path).toBe(404);
			expect(anonymous.status, path).toBe(401);
		}
		expect(await records()).toEqual([]);
	});

	it("别的怪值能走到访问检查：控制字符、emoji、换行、接近上限的长度都照常记下，不是 500", async () => {
		// 路径参数的长度上限是 128 个码元（解码之后，Fastify 的 maxParamLength，`src/http/api.ts` 的 `MAX_PATH_PARAM_LENGTH`），
		// 再长的在进访问检查之前就被 Fastify 拒绝。
		const names = ["a\u0001b", "机器人😀", "line\nbreak", "n".repeat(128)];
		for (const name of names) {
			const res = await call("DELETE", `/projects/default/feishu-bots/${encodeURIComponent(name)}`);
			expect(res.status, JSON.stringify(name)).toBe(404);
		}
		await vi.waitFor(async () => {
			// 手动时钟没动，记录的时间相同：不看顺序。
			expect((await records()).map((r) => r.resource_id).sort()).toEqual([...names].sort());
		});
	});

	it("非法的 UTF-8（%FF）和超长的参数在进访问检查之前就被 Fastify 拒绝（400、414）：这条守的是「不会是 500」，测到的是框架", async () => {
		for (const path of [
			"/projects/default/feishu-bots/%FF",
			`/projects/default/feishu-bots/${"n".repeat(129)}`,
		]) {
			const res = await call("DELETE", path);
			expect(res.status, path).toBeGreaterThanOrEqual(400);
			expect(res.status, path).toBeLessThan(500);
		}
		expect(await records()).toEqual([]);
	});

	it("记录带着响应的状态码：成功的、请求不合格的（400）、找不到的（404）各一条，先记后回填", async () => {
		const ok = await call("POST", "/projects/default/feishu-bots", {
			name: "机器人",
			webhook_url: "https://open.feishu.cn/hook/abc",
		});
		expect(ok.status).toBe(201);
		// 记录按时间排序：每个请求之间推进一下手动时钟。
		(cp.clock as ManualClock).advance(1000);
		const invalid = await call("POST", "/projects/default/feishu-bots", {
			name: "",
			webhook_url: "不是地址",
		});
		expect(invalid.status).toBe(400);
		(cp.clock as ManualClock).advance(1000);
		const missing = await call("DELETE", "/projects/default/feishu-bots/不存在");
		expect(missing.status).toBe(404);
		// onResponse 在响应发出之后才回填，等一下。
		await vi.waitFor(async () => {
			expect((await records()).map((r) => r.status)).toEqual([201, 400, 404]);
		});
		expect((await records()).map((r) => [r.route, r.resource_id])).toEqual([
			["POST /projects/:project/feishu-bots", null],
			["POST /projects/:project/feishu-bots", null],
			["DELETE /projects/:project/feishu-bots/:name", "不存在"],
		]);
	});

	it("他是成员、但这次写靠的是管理员的权限：记录里有他当时的角色；不是成员为空", async () => {
		await call("POST", "/projects/default/feishu-bots", {
			name: "甲",
			webhook_url: "https://open.feishu.cn/hook/a",
		});
		(cp.clock as ManualClock).advance(1000);
		await accounts.member("default", admin, "read_only");
		await call("POST", "/projects/default/orchestrations", { name: "场景" });
		await vi.waitFor(async () => {
			expect((await records()).map((r) => [r.route, r.member_role])).toEqual([
				["POST /projects/:project/feishu-bots", null],
				["POST /projects/:project/orchestrations", "read_only"],
			]);
		});
	});
});

describe("路径里的 ID 不是 UUID：每种凭据都得到 404 或 403，不会是 500", () => {
	// 访问检查里每一处拿路径参数去查 uuid 列的地方都要先判断格式：PostgreSQL 对不是 UUID 的字符串报
	// `invalid input syntax for type uuid`，那会变成 500。用真库、对契约里每个按 ID 定位的接口、每种凭据都请求一遍。
	let cp: TestControlPlane;
	let credentials: { name: string; headers: Record<string, string> }[];

	beforeAll(async () => {
		cp = await startTestControlPlane({ defaultCredentials: false, agentToken: "s3cret" });
		const accounts = new TestAccounts(cp.database.url);
		try {
			const editor = await accounts.user("editor1");
			await accounts.member("default", editor, "editor");
			const admin = await accounts.user("root", { admin: true });
			credentials = [
				{ name: "不带凭据", headers: {} },
				{ name: "共享令牌", headers: bearer("s3cret") },
				{ name: "个人令牌（编辑者）", headers: bearer(await accounts.personalToken(editor)) },
				{ name: "个人令牌（平台管理员）", headers: bearer(await accounts.personalToken(admin)) },
				{ name: "项目令牌", headers: bearer(await accounts.projectToken("default")) },
				{
					name: "登录 Cookie",
					headers: loginCookie(await accounts.login(editor)),
				},
				{
					name: "Agent 凭据",
					headers: bearer(await accounts.agentCredential("default", "agent-a")),
				},
				{
					name: "开发 Agent 的凭据",
					headers: bearer(
						await accounts.agentCredential("default", "dev-editor1-laptop", { userId: editor }),
					),
				},
				{
					name: "任务凭据",
					headers: bearer(await accounts.taskCredential("default", crypto.randomUUID())),
				},
			];
		} finally {
			await accounts.close();
		}
	});
	afterAll(async () => {
		await cp.close();
	});

	const byId = httpContract.filter((def) => {
		const locator = locatorOf(def);
		return locator?.from === "scenario" || locator?.from === "run" || locator?.from === "task";
	});

	it("契约里有按 ID 定位（经场景、运行、任务）的接口可测", () => {
		expect(byId.length).toBeGreaterThan(30);
	});

	for (const def of byId) {
		it(`${routeKey(def)}：ID 写成 not-a-uuid、全 0 的 UUID、带 SQL 的字符串，每种凭据都不是 500`, async () => {
			const locator = locatorOf(def);
			const idParam = locator && "param" in locator ? locator.param : "id";
			for (const id of [
				"not-a-uuid",
				"00000000-0000-0000-0000-000000000000",
				"1' or '1'='1",
				"12345",
			]) {
				const path = def.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)|\*$/g, (_all, name?: string) =>
					encodeURIComponent(name === idParam ? id : name === undefined ? "a.txt" : "x"),
				);
				for (const credential of credentials) {
					const res = await cp.fetch(path, {
						method: def.method,
						headers: { ...credential.headers, "sec-fetch-site": "same-origin" },
					});
					expect(
						res.status,
						`${def.method} ${path}（${credential.name}）：${await res.clone().text()}`,
					).toBeLessThan(500);
				}
			}
		}, 30_000);
	}
});
