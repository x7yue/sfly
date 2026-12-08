// 触发运行遇到别的写没有做完：会话令牌的触发和普通用户的触发同样及时结束（#1185）。
// 其它写请求等的时间调得很长、触发等的时间调得很短：两种触发都按短的那个回 503，没有哪一种等得更久。
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const TRIGGER_LIMIT_MS = 1_000;
const WRITE_LIMIT_MS = 5_000;

const DOCUMENT = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "host", type: "string", required: true }] },
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "${{ params.host }}" },
		},
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

describe("触发运行：会话令牌和普通用户同样及时", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let agent: FakeAgent;
	let db: pg.Client;
	let locker: pg.Client;
	let sessionToken: string;
	let scenarioId: string;

	beforeAll(async () => {
		cp = await startTestControlPlane({
			engineWaits: { lockTimeoutMs: TRIGGER_LIMIT_MS },
			sessionWriteLockTimeoutMs: WRITE_LIMIT_MS,
		});
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		locker = new pg.Client({ connectionString: cp.database.url });
		await locker.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
		const editor = await accounts.user("editor1", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		const sessionId = await accounts.session(editor, "default", { title: "改巡检节点" });
		sessionToken = await accounts.sessionTokenIn(sessionId, editor, "default", {
			name: "会话：改巡检节点",
			scopes: ["read", "run", "edit", "session_build"],
		});
		await accounts.grantAgent(sessionId, "agent-a");
		scenarioId = await new ApiClient(cp).orchestrationWith(DOCUMENT, "接口巡检");
		await accounts.grantScenario(sessionId, scenarioId);
	}, 60_000);
	afterAll(async () => {
		await locker?.query("rollback").catch(() => undefined);
		await locker?.end();
		await db?.end();
		await agent?.disconnect();
		await accounts?.close();
		await cp?.close();
	});

	const trigger = (headers: Record<string, string>) =>
		cp.fetch(`/orchestrations/${scenarioId}/runs`, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify({ params: { host: "h" } }),
		});
	const runCount = async () =>
		(await db.query<{ n: number }>("select count(*)::int as n from runs")).rows[0]?.n;

	it.each([
		["会话令牌", () => bearer(sessionToken)],
		["普通用户", () => ({})],
	])("场景被别的写占着时，%s的触发及时 503，没有创建运行", async (_who, headers) => {
		const before = await runCount();
		await locker.query("begin");
		await locker.query("select id from orchestrations where id = $1 for update", [scenarioId]);
		const started = Date.now();
		const res = await trigger(headers());
		const elapsed = Date.now() - started;
		await locker.query("rollback");

		expect(res.status, await res.clone().text()).toBe(503);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("server_busy");
		expect(elapsed, "没有及时结束").toBeGreaterThanOrEqual(TRIGGER_LIMIT_MS - 200);
		expect(elapsed, "等得比触发应有的时间长").toBeLessThan(WRITE_LIMIT_MS - 1_000);
		expect(await runCount()).toBe(before);
	});

	it("放开之后两种触发都成功", async () => {
		expect((await trigger(bearer(sessionToken))).status).toBe(201);
		expect((await trigger({})).status).toBe(201);
	});
});
