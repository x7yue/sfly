// 两个并发的吊销都先读到「还没吊销」（#1119 复审）：只有真的写成的那一个算吊销，「平台管理员的操作」里只有它写明做了什么，
// 另一个照样 204、只有接口和状态码。Agent 凭据、开发 Agent、项目令牌三种吊销都核对。
// 交错是确定的：另开一个事务锁住那一行（不改它），等两个请求的 UPDATE 都在这把锁上等着（它们之前的读已经做完、都读到没吊销），
// 再提交放行。真实控制面和数据库。
import type { AdminActionPage } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Headers = Record<string, string>;
const PROJECT = "race";

describe("并发的吊销：只有写成的那一个算做了什么", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let root: Headers;
	let login: Headers;

	const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
		const res = await cp.fetch(path, {
			method,
			credentials: "omit",
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		return { status: res.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		await accounts.project(PROJECT);
		// 平台管理员，不是这个项目的成员：他的写都记进「平台管理员的操作」。签发项目令牌只认登录。
		const rootId = await accounts.user("race_root", { admin: true });
		root = bearer(await accounts.personalToken(rootId));
		login = loginCookie(await accounts.login(rootId));
	});
	afterAll(async () => {
		await accounts?.close();
		await cp?.close();
	});

	/** 另开一个连接查：有几个 UPDATE `table` 的语句在等行锁。 */
	const waitingUpdates = async (table: string) => {
		const watcher = new pg.Client({ connectionString: cp.database.url });
		await watcher.connect();
		try {
			const { rows } = await watcher.query(
				"select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like $1",
				[`update "${table}"%`],
			);
			return rows[0]?.n as number;
		} finally {
			await watcher.end();
		}
	};

	/**
	 * 锁住 `table` 里 `where` 选中的行，同时发两个 `fire()`；两个都在 UPDATE 上等着之后提交放行。返回两个响应的状态码，和这两次
	 * 在「平台管理员的操作」里记下的 `done`（按 `route` 筛出最新的两条）。
	 */
	const race = async (
		table: string,
		where: string,
		fire: () => Promise<{ status: number }>,
		route: string,
	) => {
		const blocker = new pg.Client({ connectionString: cp.database.url });
		await blocker.connect();
		try {
			await blocker.query("begin");
			await blocker.query(`select 1 from "${table}" where ${where} for update`);
			const both = Promise.all([fire(), fire()]);
			await expect.poll(() => waitingUpdates(table)).toBe(2);
			await blocker.query("commit");
			const statuses = (await both).map((res) => res.status);
			let done: unknown[] = [];
			await vi.waitFor(async () => {
				const page = (await call("GET", `/projects/${PROJECT}/admin-actions`, root))
					.body as AdminActionPage;
				const mine = page.actions.filter((a) => a.route === route).slice(0, 2);
				expect(mine.map((a) => a.status)).toEqual([expect.any(Number), expect.any(Number)]);
				done = mine.map((a) => a.done);
			});
			return { statuses, done };
		} finally {
			await blocker.end();
		}
	};

	it("Agent 凭据：两个都 204，只有一个写明吊销了", async () => {
		const issued = (await call("POST", `/projects/${PROJECT}/agents/race-a/credentials`, root))
			.body as { credential: { id: string; prefix: string } };
		const { statuses, done } = await race(
			"agent_credentials",
			`id = '${issued.credential.id}'`,
			() =>
				call(
					"DELETE",
					`/projects/${PROJECT}/agents/race-a/credentials/${issued.credential.id}`,
					root,
				),
			"DELETE /projects/:project/agents/:name/credentials/:id",
		);
		expect(statuses).toEqual([204, 204]);
		expect(done).toEqual(
			expect.arrayContaining([
				null,
				{ kind: "agent_credential_revoked", agent: "race-a", prefix: issued.credential.prefix },
			]),
		);
	});

	it("开发 Agent：两个都 204，只有一个写明吊销了", async () => {
		const dev = (await call("POST", `/projects/${PROJECT}/dev-agents`, root, { host: "race-box" }))
			.body as { name: string };
		const { statuses, done } = await race(
			"agent_credentials",
			`agent_name = '${dev.name}' and project_id = '${PROJECT}'`,
			() => call("DELETE", `/projects/${PROJECT}/dev-agents/${dev.name}`, root),
			"DELETE /projects/:project/dev-agents/:name",
		);
		expect(statuses).toEqual([204, 204]);
		expect(done).toEqual(
			expect.arrayContaining([null, { kind: "dev_agent_revoked", agent: dev.name }]),
		);
	});

	it("项目令牌：两个都 204，只有一个写明吊销了", async () => {
		const token = (
			await call("POST", `/projects/${PROJECT}/tokens`, login, {
				name: "并发令牌",
				scopes: ["read"],
			})
		).body as { id: string };
		const { statuses, done } = await race(
			"api_tokens",
			`id = '${token.id}'`,
			() => call("DELETE", `/projects/${PROJECT}/tokens/${token.id}`, login),
			"DELETE /projects/:project/tokens/:id",
		);
		expect(statuses).toEqual([204, 204]);
		expect(done).toEqual(
			expect.arrayContaining([null, { kind: "token_revoked", name: "并发令牌" }]),
		);
	});
});
