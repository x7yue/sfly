// 建项目（`POST /projects`，#499 G）：真实控制面和数据库。平台管理员本人的登录或个人令牌能建，同时指定第一位项目管理员（不给就是自己）；
// 标识写法不对 400、重复（含 default、public）409、第一位管理员不存在 404 且项目不建；别的人、别的凭据、收窄过的个人令牌都不能建。
import type { ProjectList, ProjectView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;

describe("建项目", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	let root: Headers;
	let rootId: string;
	let lead: Headers;

	const create = async (headers: Headers, body: Record<string, unknown>) => {
		const res = await cp.fetch("/projects", {
			method: "POST",
			headers: { ...headers, "content-type": "application/json", "sec-fetch-site": "same-origin" },
			body: JSON.stringify(body),
		});
		return {
			status: res.status,
			body: (await res.json()) as ProjectView & { error?: { code: string } },
		};
	};
	const exists = async (id: string) =>
		(await db.query("select 1 from projects where id = $1", [id])).rowCount === 1;
	const listed = async (headers: Headers) =>
		((await (await cp.fetch("/projects", { headers })).json()) as ProjectList).projects;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		rootId = await accounts.user("root", { admin: true });
		root = bearer(await accounts.personalToken(rootId));
		const leadId = await accounts.user("lead");
		await accounts.member("default", leadId, "project_admin");
		lead = bearer(await accounts.personalToken(leadId));
	});
	afterAll(async () => {
		await db?.end();
		await accounts?.close();
		await cp?.close();
	});

	it("平台管理员建项目，指定第一位项目管理员：他能进、是项目管理员；建的人不是成员，仍有管理范围", async () => {
		const res = await create(root, { id: "pay", display_name: "  支付线 ", admin: "lead" });
		expect(res.status).toBe(201);
		expect(res.body).toMatchObject({ id: "pay", display_name: "支付线", role: null });
		expect(res.body.scopes).toContain("manage");
		expect((await listed(lead)).find((p) => p.id === "pay")).toMatchObject({
			role: "project_admin",
		});
		// 第一位管理员是真正的成员：最后一位管理员的规则从一开始就管着。
		const demote = await cp.fetch("/projects/pay/members/lead", {
			method: "PUT",
			headers: { ...lead, "content-type": "application/json" },
			body: JSON.stringify({ role: "editor" }),
		});
		expect(demote.status).toBe(409);
	});

	it("不给第一位管理员就是建的人自己；控制台的登录 Cookie 也能建", async () => {
		const cookie = loginCookie(await accounts.login(rootId));
		const res = await create(cookie, { id: "ops", display_name: "运维" });
		expect(res.status).toBe(201);
		expect(res.body).toMatchObject({ id: "ops", role: "project_admin" });
	});

	it("标识写法不对 400；重复（含 default、public）409；第一位管理员不存在 404，项目不建", async () => {
		for (const id of ["Pay", "-pay", "pay_x", "a".repeat(64), ""]) {
			expect((await create(root, { id, display_name: "x" })).status, id).toBe(400);
		}
		for (const id of ["default", "public", "pay"]) {
			const res = await create(root, { id, display_name: "x" });
			expect([res.status, res.body.error?.code], id).toEqual([409, "project_exists"]);
		}
		const res = await create(root, { id: "ghost", display_name: "x", admin: "nobody" });
		expect([res.status, res.body.error?.code]).toEqual([404, "user_not_found"]);
		expect(await exists("ghost")).toBe(false);
	});

	it("不是平台管理员、项目令牌、会话令牌、收窄过的个人令牌都不能建（403），不带凭据 401", async () => {
		const tries: [string, Headers][] = [
			["项目管理员", lead],
			["项目令牌", bearer(await accounts.projectToken("default"))],
			["会话令牌", bearer(await accounts.sessionToken(rootId, "default"))],
			[
				"限定了项目的个人令牌",
				bearer(await accounts.personalToken(rootId, { project: "default" })),
			],
			[
				"没有管理范围的个人令牌",
				bearer(await accounts.personalToken(rootId, { scopes: ["read"] })),
			],
		];
		for (const [name, headers] of tries) {
			expect((await create(headers, { id: "nope", display_name: "x" })).status, name).toBe(403);
		}
		const anonymous = await cp.fetch("/projects", {
			method: "POST",
			credentials: "omit",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "nope", display_name: "x" }),
		});
		expect(anonymous.status).toBe(401);
		expect(await exists("nope")).toBe(false);
	});
});
