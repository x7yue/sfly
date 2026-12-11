// 移出项目立即生效，含已经打开的事件流（#499 验收「移除后他的 Cookie、个人令牌立即访问不了」）。
// 真实控制面和数据库：用户在项目 p 里经两种凭据各打开一条运行事件流，项目管理员经接口把他移出：两条流都马上关（不等定期检查），
// 同样的凭据再请求是 404；别的成员的流不受影响。降级到只读不关流（每种角色都能读），写被拒。平台管理员被移出成员不关流（他照样能读）。
// 直接改库移出（收不到广播）时，定期重新检查在间隔内关掉。
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { SseClient } from "./support/sse-client.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

let cp: TestControlPlane | undefined;
let accounts: TestAccounts | undefined;
afterEach(async () => {
	await accounts?.close();
	await cp?.close();
	cp = undefined;
	accounts = undefined;
});

type Headers = Record<string, string>;
const waitEnded = (stream: SseClient, timeout = 5000) =>
	vi.waitFor(() => expect(stream.ended).toBe(true), { timeout });

/** 项目里的一个场景（只有入口节点）和它的一次运行：运行还没派发，事件流开着。 */
const DOCUMENT = {
	nodes: [{ id: "entry", kind: "entry", params: [] }],
	edges: [],
	packages: {},
};
async function seedRun(control: TestControlPlane, project: string, headers: Headers) {
	const send = async (method: string, path: string, body?: unknown) => {
		const res = await control.fetch(path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBeLessThan(300);
		return (await res.json()) as { id: string };
	};
	const scenario = await send("POST", `/projects/${project}/orchestrations`, { name: "巡检" });
	await send("POST", `/orchestrations/${scenario.id}/versions`, {
		base_version: 0,
		document: DOCUMENT,
	});
	const run = await send("POST", `/orchestrations/${scenario.id}/runs`, { params: {} });
async function setup(options: { streamRecheckMs?: number } = {}) {
	// 默认的定期检查间隔很长（一小时）：流被关只能是移出时的广播。
	const control = await startTestControlPlane({
		streamRecheckMs: options.streamRecheckMs ?? 3_600_000,
	});
	cp = control;
	const store = new TestAccounts(control.database.url);
	accounts = store;
	await store.project("p");
	const ids: Record<string, string> = {};
	const tokens: Record<string, Headers> = {};
	for (const [login, role] of [
		["boss", "project_admin"],
		["bob", "editor"],
		["carol", "editor"],
	] as const) {
		ids[login] = await store.user(login);
		await store.member("p", ids[login] as string, role);
		tokens[login] = bearer(await store.personalToken(ids[login] as string));
	}
	const run = await seedRun(control, "p", tokens.boss as Headers);
	const credentials = {
		cookie: loginCookie(await store.login(ids.bob as string)),
		personal: tokens.bob as Headers,
		session: bearer(await store.sessionTokenIn(bobSession, ids.bob as string, "p")),
	};
	const open = async (headers: Headers) => {
		const stream = await SseClient.open(control, `/runs/${run}/events`, headers);
		await stream.next("time");
		return stream;
	};
	const call = async (method: string, path: string, headers: Headers, body?: unknown) =>
		(
			await control.fetch(path, {
				method,
				headers: {
					...headers,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			})
		).status;
	return { control, store, ids, tokens, credentials, open, call, run };
}

describe("移出项目立即生效，含已经打开的事件流", () => {
	it("经接口移出：他用登录 Cookie、个人令牌打开的流都马上关，再请求是 404；别人的流不受影响", async () => {
		const { tokens, credentials, open, call, run } = await setup();
		const streams = {
			cookie: await open(credentials.cookie),
			personal: await open(credentials.personal),
		};
		const carol = await open(tokens.carol as Headers);
		expect(await call("DELETE", "/projects/p/members/bob", tokens.boss as Headers)).toBe(204);
		for (const [name, stream] of Object.entries(streams)) {
			await waitEnded(stream).catch(() => expect.fail(`${name} 打开的流没有关`));
		}
		for (const [name, headers] of Object.entries(credentials)) {
			expect(await call("GET", `/runs/${run}`, headers), name).toBe(404);
			expect(await call("GET", "/projects/p/orchestrations", headers), name).toBe(404);
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(carol.ended).toBe(false);
		carol.close();
	});

	it("降级到只读：流照常开着（每种角色都能读），写被拒", async () => {
		const { tokens, credentials, open, call } = await setup();
		const streams = await Promise.all(Object.values(credentials).map(open));
		const demote = { role: "read_only" };
		expect(await call("PUT", "/projects/p/members/bob", tokens.boss as Headers, demote)).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(streams.map((s) => s.ended)).toEqual([false, false]);
		expect(
			await call("POST", "/projects/p/orchestrations", credentials.personal, { name: "x" }),
		).toBe(403);
		for (const stream of streams) stream.close();
	});

	it("平台管理员被移出成员：他在每个项目里都能读，流不关", async () => {
		const { control, store, tokens, call, run } = await setup();
		const rootId = await store.user("root", { admin: true });
		await store.member("p", rootId, "editor");
		const root = bearer(await store.personalToken(rootId));
		const stream = await SseClient.open(control, `/runs/${run}/events`, root);
		await stream.next("time");
		expect(await call("DELETE", "/projects/p/members/root", tokens.boss as Headers)).toBe(204);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(stream.ended).toBe(false);
		stream.close();
	});

	it("直接改库移出（收不到广播）：定期重新检查在间隔内关掉他的流，别人的不关", async () => {
		const { control, ids, tokens, credentials, open } = await setup({ streamRecheckMs: 100 });
		const streams = await Promise.all(Object.values(credentials).map(open));
		const carol = await open(tokens.carol as Headers);
		const db = new pg.Client({ connectionString: control.database.url });
		await db.connect();
		await db.query("delete from project_members where project_id = 'p' and user_id = $1", [
			ids.bob,
		]);
		await db.end();
		for (const stream of streams) await waitEnded(stream);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(carol.ended).toBe(false);
		carol.close();
	});

	it("公共项目不整个豁免：公共项目里的运行的流，用户被移出（直接改库）后同样在间隔内关掉；平台管理员不是成员也照常开着", async () => {
		const { control, store, ids } = await setup({ streamRecheckMs: 100 });
		const rootId = await store.user("root", { admin: true });
		const root = bearer(await store.personalToken(rootId));
		await store.member("public", ids.bob as string, "editor");
		const run = await seedRun(control, "public", root);
		const open = async (headers: Headers) => {
			const stream = await SseClient.open(control, `/runs/${run}/events`, headers);
			await stream.next("time");
			return stream;
		};
		const bob = await open(bearer(await store.personalToken(ids.bob as string)));
		const rootStream = await open(root);
		const db = new pg.Client({ connectionString: control.database.url });
		await db.connect();
		await db.query("delete from project_members where project_id = 'public' and user_id = $1", [
			ids.bob,
		]);
		await db.end();
		await waitEnded(bob);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(rootStream.ended).toBe(false);
		rootStream.close();
	});
});
