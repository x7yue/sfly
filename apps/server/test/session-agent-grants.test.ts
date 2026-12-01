// 会话触发的运行只能用会话勾选了的 Agent（#495 第 2 部分）：触发准入拦下派发到没勾选的 Agent 的场景——是项目里的 Agent 时存成
// 待批准的操作（202，#496；批准之后的执行见 pending-operation-kinds.test.ts），取自 secret 参数的、不是项目里的 403 `agent_not_granted`——
// 通过了把勾选的快照记在运行上（`runs.granted_agents`），派发前按快照再核对一次（之后改勾选不影响这次运行）；人触发的不受限制。
// 真实控制面、真实 PostgreSQL、假 Agent；会话和会话令牌直接写库造。
import type { PendingOperationAccepted, RunView } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import {
	packageArchive,
	packageMetadata,
	publishInit,
	publishPackage,
} from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const JSON_HEADERS = { "content-type": "application/json" };

/** 入口 → a → b，两个节点都在 `agent`（默认 Agent）上；`subAgent` 给了时 b 换到它上面。 */
const document = (agent: string, subAgent?: string) => ({
	default_agent: agent,
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", inputs: { v: "1" } },
		{
			id: "b",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "2" },
			...(subAgent ? { agent: subAgent } : {}),
		},
	],
	edges: [
		{ from: "entry", to: "a", kind: "chain" },
		{ from: "a", to: "b", kind: "chain" },
	],
	packages: { stub: "1.0.0" },
});

/** 入口 → a（`agent-a`）→ 异步任务节点 spawn；子流程 sub → c（`agent-b`）。 */
const withSubflow = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo", inputs: { v: "1" } },
		{ id: "spawn", kind: "async", params: {} },
		{ id: "sub", kind: "subflow_entry", name: "sub", params: [] },
		{
			id: "c",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { v: "3" },
			agent: "agent-b",
		},
	],
	edges: [
		{ from: "entry", to: "a", kind: "chain" },
		{ from: "a", to: "spawn", kind: "chain" },
		{ from: "spawn", to: "sub", kind: "dispatch" },
		{ from: "sub", to: "c", kind: "chain" },
	],
	packages: { stub: "1.0.0" },
};

/** clean(source: AgentName)：节点会访问 `source` 这台 Agent（「Agent」类型的输入，ADR 0019）；pick 输出一个 Agent 名字。 */
const logsMetadata = packageMetadata({
	name: "logs",
	version: "1.0.0",
	nodes: [
		{
			name: "clean",
			title: "清洗",
			entry: "logs:clean",
			inputs: {
				type: "object",
				properties: { source: { type: "string", "x-sfly-type": "agent" } },
				required: ["source"],
				order: ["source"],
			},
			outputs: { type: "object", properties: {} },
		},
		{
			name: "pick",
			title: "选择",
			entry: "logs:pick",
			inputs: { type: "object", properties: {} },
			outputs: { type: "object", properties: { agent: { type: "string" } } },
		},
	],
});

/** 入口（参数 src，`secret` 时是 secret 参数）→ [pick →] c：c 在 `agent-a` 上，输入 source 选 `source` 写的 Agent。 */
const withAgentInput = (source: string, options: { pick?: boolean; secret?: boolean } = {}) => ({
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [{ name: "src", type: "string", ...(options.secret ? { secret: true } : {}) }],
		},
		...(options.pick
			? [{ id: "pick", kind: "package", package: "logs", node: "pick", inputs: {} }]
			: []),
		{ id: "c", kind: "package", package: "logs", node: "clean", inputs: { source } },
	],
	edges: options.pick
		? [
				{ from: "entry", to: "pick", kind: "chain" },
				{ from: "pick", to: "c", kind: "chain" },
			]
		: [{ from: "entry", to: "c", kind: "chain" }],
	packages: { logs: "1.0.0" },
});

interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}

describe("会话触发的运行只能用会话勾选了的 Agent", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let db: pg.Client;
	let editor: string;
	let editorToken: string;
	let agentA: FakeAgent;
	let agentB: FakeAgent;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		db = new pg.Client({ connectionString: cp.database.url });
		await db.connect();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		const published = await cp.fetch(
			"/projects/default/packages",
			publishInit(packageArchive(logsMetadata)),
		);
		expect(published.status, await published.text()).toBe(201);
		editor = await accounts.user("agent_grants_editor", { displayName: "小编" });
		await accounts.member("default", editor, "editor");
		editorToken = await accounts.personalToken(editor);
		agentA = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		agentB = await FakeAgent.connect(cp.grpcUrl, { name: "agent-b" });
	}, 60_000);

	afterAll(async () => {
		await agentA?.disconnect();
		await agentB?.disconnect();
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
	/** 编辑者在默认项目里建一个场景、保存第 1 版。 */
	const scenario = async (doc: unknown): Promise<string> => {
		const created = await json<{ id: string }>(
			await cp.fetch("/projects/default/orchestrations", {
				method: "POST",
				headers: { ...JSON_HEADERS, ...bearer(editorToken) },
				body: JSON.stringify({ name: `场景-${Math.random().toString(36).slice(2, 8)}` }),
			}),
			201,
		);
		await json(
			await cp.fetch(`/orchestrations/${created.id}/versions`, {
				method: "POST",
				headers: { ...JSON_HEADERS, ...bearer(editorToken) },
				body: JSON.stringify({ document: doc, base_version: 0 }),
			}),
			201,
		);
		return created.id;
	};
	/** 编辑者的一个会话（勾选了 `agents`）和它的会话令牌。 */
	const session = async (agents: string[]) => {
		const sessionId = await accounts.session(editor, "default", { title: "联调" });
		for (const agent of agents) {
			await db.query(
				"insert into session_agents (session_id, project_id, agent_name) values ($1, 'default', $2)",
				[sessionId, agent],
			);
		}
		const token = await accounts.sessionTokenIn(sessionId, editor, "default", {
			name: "会话：联调",
			scopes: ["read", "run", "edit"],
		});
		return { sessionId, token };
	};
	const trigger = (id: string, token: string, params: Record<string, unknown> = {}) =>
		cp.fetch(`/orchestrations/${id}/runs`, {
			method: "POST",
			headers: { ...JSON_HEADERS, ...bearer(token) },
			body: JSON.stringify({ params }),
		});
	const grantedOf = async (runId: string) =>
		(
			await db.query<{ granted_agents: string[] | null }>(
				"select granted_agents from runs where id = $1",
				[runId],
			)
		).rows[0]?.granted_agents;
	/** 会话令牌用了没勾选的 Agent、可以批准：202，返回操作（不触发）。 */
	const pending = async (res: Response) =>
		(await json<PendingOperationAccepted>(res, 202)).pending_operation;
	const operationsOf = async (sessionId: string) =>
		Number(
			(
				await db.query<{ n: string }>(
					"select count(*) as n from pending_operations where session_id = $1",
					[sessionId],
				)
			).rows[0]?.n,
		);
	const runsOf = async (sessionId: string) =>
		Number(
			(
				await db.query<{ n: string }>("select count(*) as n from runs where session_id = $1", [
					sessionId,
				])
			).rows[0]?.n,
		);

	it("人触发的不受限制：运行上不记勾选（null）", async () => {
		const id = await scenario(document("agent-a"));
		const run = await json<RunView>(await trigger(id, editorToken), 201);
		expect(await grantedOf(run.id)).toBeNull();
		await agentA.succeed(await agentA.nextAssign());
		await agentA.succeed(await agentA.nextAssign());
	});

	it("会话没勾选节点派发到的 Agent：存成待批准的操作（202，种类 agent），列出没勾选的（按名字排），不产生运行", async () => {
		const id = await scenario(document("agent-a", "agent-b"));
		const { sessionId, token } = await session(["agent-a"]);
		const op = await pending(await trigger(id, token));
		expect(op).toMatchObject({ kind: "agent", agents: ["agent-b"], status: "pending" });
		expect(op.reason).toContain("agent-b");
		expect(op.reason).toContain("会话页勾选");
		expect(await runsOf(sessionId)).toBe(0);

		const none = await session([]);
		expect((await pending(await trigger(id, none.token))).agents).toEqual(["agent-a", "agent-b"]);
		expect(await runsOf(none.sessionId)).toBe(0);
	});

	it("用到的 Agent 不是项目里的（不存在、别的项目的）：403 agent_not_granted，不能批准（会话也勾选不了它）", async () => {
		const id = await scenario(document("agent-a", "agent-gone"));
		const { sessionId, token } = await session([]);
		const body = await json<ErrorBody>(await trigger(id, token), 403);
		expect(body.error.code).toBe("agent_not_granted");
		// 项目里的 agent-a 和不存在的 agent-gone 一起没勾选：整个请求不能批准，两台都列出来。
		expect(body.error.details).toEqual({ agents: ["agent-a", "agent-gone"] });
		expect(await operationsOf(sessionId)).toBe(0);
		expect(await runsOf(sessionId)).toBe(0);
	});

	it("勾选了：照常触发，运行上记下触发时勾选的快照；之后改勾选不影响这次运行", async () => {
		const id = await scenario(document("agent-a"));
		const { sessionId, token } = await session(["agent-a", "agent-b"]);
		const run = await json<RunView>(await trigger(id, token), 201);
		expect(await grantedOf(run.id)).toEqual(["agent-a", "agent-b"]);
		await agentA.succeed(await agentA.nextAssign());
		// 触发之后发起人把 agent-a 去掉：这次运行按触发时的快照，b 照常派发到 agent-a。
		await db.query("delete from session_agents where session_id = $1", [sessionId]);
		await agentA.succeed(await agentA.nextAssign());
		await eventually(async () => {
			const view = await json<RunView>(await cp.fetch(`/runs/${run.id}`), 200);
			expect(view.status).toBe("success");
		});
	});

	it("派发前按运行上的快照再核对：快照里没有节点的 Agent 时，任务以 config_error 失败、不入队", async () => {
		const id = await scenario(document("agent-a"));
		const { token } = await session(["agent-a"]);
		const run = await json<RunView>(await trigger(id, token), 201);
		const first = await agentA.nextAssign();
		// 触发准入之后快照才变了（准入拦不到的：子流程、运行中途才派发的节点走的是同一处核对）。
		await db.query("update runs set granted_agents = '{}' where id = $1", [run.id]);
		await agentA.succeed(first);
		await eventually(async () => {
			const view = await json<RunView>(await cp.fetch(`/runs/${run.id}`), 200);
			expect(view.status).toBe("failed");
		});
		const b = await new ApiClient(cp).node(run.id, "b");
		expect(b.status).toBe("failed");
		expect(b.error?.kind).toBe("config_error");
		expect(b.error?.message).toContain("Agent agent-a 不在触发时会话的勾选里");
		// 没有派给 Agent：b 只有这一次失败的尝试，没有派发过。
		expect(b.attempts.map((a) => a.status)).toEqual(["failed"]);
	});
	describe("子流程：在触发之后、子流程创建之前改", () => {
		/** 触发，拿住 a 的派发（父任务还没完成，子流程还没创建），做 `change`，再让 a 成功：之后才创建子流程。 */
		const runUntilSubflow = async (token: string, change: (runId: string) => Promise<void>) => {
			const id = await scenario(withSubflow);
			const run = await json<RunView>(await trigger(id, token), 201);
			const a = await agentA.nextAssign();
			expect(a.nodeId).toBe("a");
			expect(
				(
					await db.query("select count(*)::int as n from chain_instances where run_id = $1", [
						run.id,
					])
				).rows[0],
			).toEqual({ n: 1 });
			await change(run.id);
			await agentA.succeed(a);
			return run.id;
		};

		it("撤销会话的勾选：子流程按触发时的快照，照常派发到那台 Agent", async () => {
			const { sessionId, token } = await session(["agent-a", "agent-b"]);
			const runId = await runUntilSubflow(token, async () => {
				await db.query(
					"delete from session_agents where session_id = $1 and agent_name = 'agent-b'",
					[sessionId],
				);
			});
			const c = await agentB.nextAssign();
			expect(c.nodeId).toBe("c");
			await agentB.succeed(c);
			expect(await grantedOf(runId)).toEqual(["agent-a", "agent-b"]);
		});

		it("快照里没有子流程节点的 Agent：子流程里的任务以 config_error 失败、不入队，那台 Agent 收不到", async () => {
			const { token } = await session(["agent-a", "agent-b"]);
			// 触发准入之后快照才变（准入查过子流程里的节点，正常触发到不了这一步）：子流程创建时走派发前的核对。
			const runId = await runUntilSubflow(token, async (id) => {
				await db.query("update runs set granted_agents = '{agent-a}' where id = $1", [id]);
			});
			await eventually(async () => {
				const run = await new ApiClient(cp).run(runId);
				const c = run.chains
					.find((chain) => chain.chain_id === "sub")
					?.nodes.find((node) => node.node_id === "c");
				expect(c?.status).toBe("failed");
				expect(c?.error?.kind).toBe("config_error");
				expect(c?.error?.message).toContain("Agent agent-b 不在触发时会话的勾选里");
				expect(c?.attempts.map((attempt) => attempt.status)).toEqual(["failed"]);
			});
			await agentB.expectNoAssign();
		});

		it("子流程节点的 Agent 没勾选：触发时就拦下（待批准的操作），不产生运行", async () => {
			const id = await scenario(withSubflow);
			const { sessionId, token } = await session(["agent-a"]);
			expect((await pending(await trigger(id, token))).agents).toEqual(["agent-b"]);
			expect(await runsOf(sessionId)).toBe(0);
		});
	});

	describe("「Agent」类型的输入选的 Agent", () => {
		it("写死的名字没勾选：待批准的操作，说明指出节点和输入；勾选了照常派发，引用的 Agent 随任务下发", async () => {
			const id = await scenario(withAgentInput("agent-b"));
			const { sessionId, token } = await session(["agent-a"]);
			const op = await pending(await trigger(id, token, { src: "x" }));
			expect(op.agents).toEqual(["agent-b"]);
			expect(op.reason).toContain("节点 c 的输入 source 选择了 Agent agent-b");
			expect(await runsOf(sessionId)).toBe(0);
			await agentA.expectNoAssign();

			const both = await session(["agent-a", "agent-b"]);
			await json<RunView>(await trigger(id, both.token, { src: "x" }), 201);
			const c = await agentA.nextAssign();
			expect(c.referencedAgents.map((agent) => agent.name)).toEqual(["agent-b"]);
			await agentA.succeed(c);
		});

		it("引用入口参数：按触发时的值查；没勾选的待批准，勾选了的照常", async () => {
			const id = await scenario(withAgentInput("${{ params.src }}"));
			const { sessionId, token } = await session(["agent-a"]);
			const op = await pending(await trigger(id, token, { src: "agent-b" }));
			expect(op.agents).toEqual(["agent-b"]);
			expect(op.reason).toContain("节点 c 的输入 source 选择了 Agent agent-b（取自入口参数）");
			expect(await runsOf(sessionId)).toBe(0);

			await json<RunView>(await trigger(id, token, { src: "agent-a" }), 201);
			const c = await agentA.nextAssign();
			expect(c.inputs).toMatchObject({ source: "agent-a" });
			await agentA.succeed(c);
		});

		it("静态用到的和入口参数选出的都没勾选：一次列全（202 的 agents 两台都有）；不改场景、不改勾选直接批准，运行照常触发、两台都放开", async () => {
			const id = await scenario(withAgentInput("${{ params.src }}"));
			const { sessionId, token } = await session([]);
			const op = await pending(await trigger(id, token, { src: "agent-b" }));
			expect(op.agents).toEqual(["agent-a", "agent-b"]);
			expect(op.reason).toContain("节点 c 派发到 Agent agent-a");
			expect(op.reason).toContain("选择了 Agent agent-b（取自入口参数）");
			expect(await runsOf(sessionId)).toBe(0);

			// 发起人自己（人的凭据）批准：以他的身份重放，勾选快照是会话的勾选（空）加上这两台。
			const decided = await json<{
				pending_operation: { status: string; result: { status: number } | null };
			}>(
				await cp.fetch(`/sessions/${sessionId}/operations/${op.id}/approve`, {
					method: "POST",
					headers: bearer(editorToken),
				}),
				200,
			);
			expect(decided.pending_operation).toMatchObject({
				status: "succeeded",
				result: { status: 201 },
			});
			const runs = await db.query<{ id: string; granted_agents: string[] }>(
				"select id, granted_agents from runs where session_id = $1",
				[sessionId],
			);
			expect(runs.rows.map((r) => r.granted_agents)).toEqual([["agent-a", "agent-b"]]);
			const c = await agentA.nextAssign();
			expect(c.inputs).toMatchObject({ source: "agent-b" });
			await agentA.succeed(c);
		});

		it("静态的缺项可以批准、但请求别处不合法（参数的类型不对）：照旧 403 列出静态的缺项，不存成待批准的操作（批准了也做不成）", async () => {
			const id = await scenario(withAgentInput("${{ params.src }}"));
			const { sessionId, token } = await session([]);
			const body = await json<ErrorBody>(await trigger(id, token, { src: 42 }), 403);
			expect(body.error.code).toBe("agent_not_granted");
			expect(body.error.details).toEqual({ agents: ["agent-a"] });
			expect(await operationsOf(sessionId)).toBe(0);
			expect(await runsOf(sessionId)).toBe(0);
		});

		it("值取自 secret 参数：403、不能批准（名字本身是 secret，不存进待批准的操作），说明和 details 里打码，不回显值", async () => {
			const id = await scenario(withAgentInput("${{ params.src }}", { secret: true }));
			const { sessionId, token } = await session(["agent-a"]);
			const res = await trigger(id, token, { src: "agent-b" });
			const text = await res.clone().text();
			const body = await json<ErrorBody>(res, 403);
			expect(body.error.code).toBe("agent_not_granted");
			expect(text).not.toContain("agent-b");
			expect(await operationsOf(sessionId)).toBe(0);
		});

		it("值来自前面节点的输出：派发前按快照查，没勾选的任务以 config_error 失败、不派发", async () => {
			const id = await scenario(withAgentInput("${{ nodes.pick.outputs.agent }}", { pick: true }));
			const { token } = await session(["agent-a"]);
			const run = await json<RunView>(await trigger(id, token, { src: "x" }), 201);
			await agentA.succeed(await agentA.nextAssign(), { agent: "agent-b" });
			await eventually(async () => {
				const c = await new ApiClient(cp).node(run.id, "c");
				expect(c.status).toBe("failed");
				expect(c.error?.kind).toBe("config_error");
				expect(c.error?.message).toContain(
					"节点 c 的输入 source 选择的 Agent agent-b 不在触发时会话的勾选里",
				);
				expect(c.attempts.map((attempt) => attempt.status)).toEqual(["failed"]);
			});
			await agentA.expectNoAssign();
		});
	});
});
