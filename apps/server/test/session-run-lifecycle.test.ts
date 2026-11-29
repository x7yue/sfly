// #495 验收标准里还没有专门用例的两条：
// - 会话令牌复制项目里任何场景（不需要勾选）得到属于会话的副本，能改、能触发；没勾选的原场景也能触发，只要用到的 Agent 在勾选里；
// - 发起人被降为只读、移出项目或停用之后，会话之前触发的运行照常跑完（会话令牌之后的请求被拒，已经开始的运行不受影响）。
// 真实控制面、真实 PostgreSQL、假 Agent；会话和会话令牌直接写库造。
import type { RunView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const JSON_HEADERS = { "content-type": "application/json" };

/** 入口 → a → b，都在 agent-a 上。 */
const document = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", inputs: { v: "1" } },
		{ id: "b", kind: "package", package: "stub", node: "echo", inputs: { v: "2" } },
	],
	edges: [
		{ from: "entry", to: "a", kind: "chain" },
		{ from: "a", to: "b", kind: "chain" },
	],
	packages: { stub: "1.0.0" },
};

describe("会话令牌：复制、触发，发起人之后的变化不影响已经开始的运行（#495）", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	let agent: FakeAgent;
	let owner: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		owner = await accounts.user("lifecycle_owner");
		await accounts.member("default", owner, "project_admin");
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	}, 60_000);
	afterAll(async () => {
		await agent?.disconnect();
		await db?.end();
		await accounts?.close();
		await cp?.close();
	});
	beforeEach(async () => {
		await db.query(
			"update runs set status = 'cancelled', ended_at = now() where status = 'running'",
		);
		await db.query(
			"update tasks set status = 'cancelled', ended_at = now() where status in ('queued', 'dispatched', 'running')",
		);
	});

	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	const send = (token: string, method: string, path: string, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: { ...(body === undefined ? {} : JSON_HEADERS), ...bearer(token) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	/** 项目管理员建的场景（不是任何会话建的、没有被勾选），保存第 1 版。 */
	const scenario = async (name: string): Promise<string> => {
		const token = await accounts.personalToken(owner);
		const created = await json<{ id: string }>(
			await send(token, "POST", "/projects/default/orchestrations", { name }),
			201,
		);
		await json(
			await send(token, "POST", `/orchestrations/${created.id}/versions`, {
				document,
				base_version: 0,
			}),
			201,
		);
		return created.id;
	};
	/** 一个编辑者（每条用例一个新的：用例里会改他的角色）的会话，勾选了 agent-a，和它的会话令牌。 */
	const editorSession = async (login: string) => {
		const user = await accounts.user(login);
		await accounts.member("default", user, "editor");
		const sessionId = await accounts.session(user, "default", { title: "联调" });
		await accounts.grantAgent(sessionId, "agent-a");
		const token = await accounts.sessionTokenIn(sessionId, user, "default", {
			scopes: ["read", "run", "edit"],
		});
		return { user, sessionId, token };
	};
	const trigger = (token: string, id: string) =>
		send(token, "POST", `/orchestrations/${id}/runs`, { params: {} });
	const statusOf = async (runId: string) =>
		(await json<RunView>(await cp.fetch(`/runs/${runId}`), 200)).status;

	it("复制没勾选的场景：副本属于会话，能改、能触发；没勾选的原场景也能触发（用到的 Agent 在勾选里）", async () => {
		const source = await scenario("巡检");
		const { sessionId, token } = await editorSession("lifecycle_copier");
		const copy = await json<{ id: string }>(
			await send(token, "POST", `/orchestrations/${source}/copy`, { name: "巡检-联调" }),
			201,
		);
		expect(
			(await db.query("select session_id from orchestrations where id = $1", [copy.id])).rows,
		).toEqual([{ session_id: sessionId }]);
		// 改副本：存第 2 版。
		const edited = structuredClone(document);
		(edited.nodes[1] as { inputs: unknown }).inputs = { v: "改过" };
		await json(
			await send(token, "POST", `/orchestrations/${copy.id}/versions`, {
				document: edited,
				base_version: 1,
			}),
			201,
		);
		// 触发副本、触发原场景（会话没勾选它）：都成功、都跑完。副本派下去的是改过的第 2 版（a 的 v 是「改过」），
		// 原场景派下去的仍是原来的「1」。
		for (const [id, v] of [
			[copy.id, "改过"],
			[source, "1"],
		] as const) {
			const run = await json<RunView>(await trigger(token, id), 201);
			const a = await agent.nextAssign();
			expect(a.runId).toBe(run.id);
			expect(a.nodeId).toBe("a");
			expect(a.inputs).toEqual({ v });
			await agent.succeed(a);
			await agent.succeed(await agent.nextAssign());
			await eventually(async () => expect(await statusOf(run.id)).toBe("success"));
		}
	});

	// 之后的触发按变化各自被拒：只读的 403（没有「run」）、移出项目的 404（不是成员，看不到项目里的资源）、停用的 401（令牌失效）。
	for (const [label, change, refused] of [
		[
			"降为只读",
			(user: string) =>
				db.query("update project_members set role = 'read_only' where user_id = $1", [user]),
			403,
		],
		[
			"移出项目",
			(user: string) => db.query("delete from project_members where user_id = $1", [user]),
			404,
		],
		[
			"停用",
			(user: string) => db.query("update users set disabled_at = now() where id = $1", [user]),
			401,
		],
	] as const) {
		it(`发起人被${label}：之前触发的运行照常跑完（后面的节点照常派发），会话令牌之后的触发被拒`, async () => {
			const id = await scenario(`巡检-${label}`);
			const { user, token } = await editorSession(
				`lifecycle_${label === "降为只读" ? "ro" : label === "移出项目" ? "out" : "off"}`,
			);
			const run = await json<RunView>(await trigger(token, id), 201);
			const a = await agent.nextAssign();
			await change(user);
			await agent.succeed(a);
			// 第二个节点在发起人变化之后才派发：照常派发、跑完。
			const b = await agent.nextAssign();
			expect(b.nodeId).toBe("b");
			await agent.succeed(b);
			await eventually(async () => expect(await statusOf(run.id)).toBe("success"));
			const again = await trigger(token, id);
			expect(again.status, await again.text()).toBe(refused);
			await agent.expectNoAssign();
		});
	}
});
