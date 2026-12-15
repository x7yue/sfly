// 个人令牌和项目令牌经 HTTP 的共享夹具（#1026）：真实控制面、真库、手动时钟，以及签发、列出、吊销、查库用的小工具。
// tokens-http.test.ts 和 tokens-http-project.test.ts 各自 beforeEach(resetTokensHttp)、afterEach(closeTokensHttp)；
// 测试正文照旧写 cp / accounts / call(……)，导出的可变状态靠 ESM live binding 读到最新值。
import { Writable } from "node:stream";
import pg from "pg";
import { expect, vi } from "vitest";
import { ApiClient } from "./api-client.js";
import { loginCookie, TestAccounts } from "./credentials.js";
import type { ManualClock } from "./manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

const ADMIN = { loginName: "root", password: "admin-password-1" };
export const PASSWORD = "user-password-1";
export const DAY = 86_400_000;
const JSON_HEADERS = { "content-type": "application/json" };

export interface Issued {
	id: string;
	kind: string;
	name: string;
	prefix: string;
	scopes: string[];
	project: string | null;
	created_at: string;
	expires_at: string | null;
	revoked_at: string | null;
	last_used_at: string | null;
	current: boolean;
	token: string;
}

export let cp: TestControlPlane;
export let accounts: TestAccounts;
export let db: pg.Client;
export let clock: ManualClock;
export let adminCookie: string;
export let logs: string[] = [];

// 每个用例一套控制面、一个库连接、一个新的手动时钟，日志重新开始收。
export async function resetTokensHttp(): Promise<void> {
	logs = [];
	const stream = new Writable({
		write(chunk, _encoding, done) {
			logs.push(String(chunk));
			done();
		},
	});
	cp = await startTestControlPlane({
		defaultCredentials: false,
		initialAdmin: ADMIN,
		logger: { stream },
	});
	clock = cp.clock as ManualClock;
	accounts = new TestAccounts(cp.database.url);
	db = new pg.Client({ connectionString: cp.database.url });
	await db.connect();
	adminCookie = await login("root", ADMIN.password);
}

export async function closeTokensHttp(): Promise<void> {
	vi.restoreAllMocks();
	await db.end();
	await accounts.close();
	await cp.close();
}

// ---- 小工具：请求、登录、建用户、签发、读错误、查库、默认项目里一个场景

export const call = (
	headers: Record<string, string>,
	method: string,
	path: string,
	body?: unknown,
): Promise<Response> =>
	cp.fetch(path, {
		method,
		headers: { ...(body === undefined ? {} : JSON_HEADERS), ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
export const withCookie = (cookie: string) => loginCookie(cookie);

export async function login(loginName: string, password: string): Promise<string> {
	const res = await cp.fetch("/auth/login", {
		method: "POST",
		headers: JSON_HEADERS,
		body: JSON.stringify({ login_name: loginName, password }),
	});
	expect(res.status, await res.clone().text()).toBe(200);
	return /sfly_login=([^;]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}

/** 管理员建一个有真实密码的用户（可以用账号密码换令牌）；返回用户 ID。 */
export async function user(loginName: string, options: { admin?: boolean } = {}): Promise<string> {
	const res = await call(withCookie(adminCookie), "POST", "/users", {
		login_name: loginName,
		display_name: loginName,
		password: PASSWORD,
		is_platform_admin: options.admin ?? false,
	});
	expect(res.status, await res.clone().text()).toBe(201);
	return ((await res.json()) as { id: string }).id;
}

/** 用 Cookie 签发个人令牌。 */
export async function personal(cookie: string, body: Record<string, unknown>): Promise<Response> {
	return call(withCookie(cookie), "POST", "/account/tokens", body);
}
export async function personalOk(cookie: string, body: Record<string, unknown>): Promise<Issued> {
	const res = await personal(cookie, body);
	expect(res.status, await res.clone().text()).toBe(201);
	return (await res.json()) as Issued;
}
export async function projectOk(
	cookie: string,
	project: string,
	body: Record<string, unknown>,
): Promise<Issued> {
	const res = await call(withCookie(cookie), "POST", `/projects/${project}/tokens`, body);
	expect(res.status, await res.clone().text()).toBe(201);
	return (await res.json()) as Issued;
}
export const errorOf = async (res: Response) =>
	((await res.json()) as { error: { code: string; message: string } }).error;
export const row = async (sql: string, params: unknown[] = []) =>
	(await db.query(sql, params)).rows[0];

/** 默认项目里一个场景（触发运行用）。 */
export const scenario = () =>
	new ApiClient(cp.asTester()).orchestrationWith({
		default_agent: "agent-a",
		nodes: [{ id: "entry", kind: "entry", params: [] }],
		edges: [],
		packages: {},
	});
