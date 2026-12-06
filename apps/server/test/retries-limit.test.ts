// 节点的重试次数有上限：保存和检查拒绝（400，同一句话）；库里已有的超限版本在触发前的预检里报配置错误；
// 已经触发的运行走到这个节点时它以 config_error 失败（不重试、不派发）；上限以内的最大值照常重试。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { NODE_RETRIES_MAX } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { ErrorKind, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const TOO_MANY = 1000;
const MESSAGE = (label: string, actual: number = TOO_MANY) =>
	`节点 ${label}：retries 必须是 0 到 100 之间的整数，实际是 ${actual}`;

type NodeSpec = { id: string; retries?: number; display_name?: string };

describe("节点的重试次数上限", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];
	const connect = async () => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		agents.push(agent);
		return agent;
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const scenario = (...nodes: NodeSpec[]) => ({
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			...nodes.map((n) => ({ ...n, kind: "package", package: "stub", node: "echo", inputs: {} })),
		],
		edges: nodes.map((n, i) => ({
			from: i === 0 ? "entry" : (nodes[i - 1] as NodeSpec).id,
			to: n.id,
			kind: "chain",
		})),
		packages: { stub: "1.0.0" },
	});

	/** 绕过保存校验，把已保存的版本里节点 `nodeId` 的重试次数改成 `value`：模拟升级前保存的版本。 */
	const tamper = async (orchestrationId: string, nodeId: string, value: number) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{
				id: string;
				document: { nodes: Array<{ id: string }> };
			}>("select id, document from orchestration_versions where orchestration_id = $1", [
				orchestrationId,
			]);
			for (const row of rows) {
				(row.document.nodes.find((n) => n.id === nodeId) as { retries?: number }).retries = value;
				await client.query("update orchestration_versions set document = $1 where id = $2", [
					JSON.stringify(row.document),
					row.id,
				]);
			}
		} finally {
			await client.end();
		}
	};

	describe("保存和检查", () => {
		it("保存时被拒绝（400），错误信息写明是哪个节点、字段、范围、实际是多少", async () => {
			const id = await api.createOrchestration("重试超限");
			const res = await api.post(`/orchestrations/${id}/versions`, {
				base_version: 0,
				document: scenario({ id: "a", retries: TOO_MANY, display_name: "重试很多次" }),
			});

			expect(res.status).toBe(400);
			const body = (await res.json()) as { error: { message: string } };
			expect(body.error.message).toContain(MESSAGE("重试很多次（a）"));
		});

		it("检查（POST /check，sfly scenario check）和保存一样：400，同一句错误信息，没有保存", async () => {
			const id = await api.createOrchestration("重试超限检查");
			const checked = await api.post(`/orchestrations/${id}/check`, {
				document: scenario({ id: "a", retries: TOO_MANY }),
			});

			expect(checked.status).toBe(400);
			expect(((await checked.json()) as { error: { message: string } }).error.message).toContain(
				MESSAGE("a"),
			);
			expect(
				(await api.getJson<{ versions: unknown[] }>(`/orchestrations/${id}/versions`)).versions,
			).toHaveLength(0);
		});

		it("scenario edit 把别的字段改成合法值，但文档里已经有超限的重试次数：同样 400", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: 2 }));
			await tamper(id, "a", TOO_MANY);
			await cp.restart();
			const res = await api.post(`/orchestrations/${id}/edits`, {
				base_version: 1,
				operations: [{ op: "set", node: "a", field: "timeout", value: 30 }],
			});

			expect(res.status).toBe(400);
			expect(JSON.stringify(await res.json())).toContain(MESSAGE("a"));
		});

		it("上限本身可以保存，超过一的不行", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: NODE_RETRIES_MAX }));
			const head = await api.getJson<{ document: { nodes: Array<Record<string, unknown>> } }>(
				`/orchestrations/${id}/head`,
			);
			expect(head.document.nodes[1]?.retries).toBe(NODE_RETRIES_MAX);

			const other = await api.createOrchestration("多一次");
			const res = await api.post(`/orchestrations/${other}/versions`, {
				base_version: 0,
				document: scenario({ id: "a", retries: NODE_RETRIES_MAX + 1 }),
			});
			expect(res.status).toBe(400);
		});
	});

	describe("库里已有的超限版本（升级前保存的）", () => {
		it("读得出来；触发前的预检阻断，指到这个节点的 retries；触发被拒绝（400）", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: 2 }));
			await connect();
			await tamper(id, "a", TOO_MANY);
			await cp.restart();

			const head = await api.getJson<{ document: { nodes: Array<Record<string, unknown>> } }>(
				`/orchestrations/${id}/head`,
			);
			expect(head.document.nodes[1]?.retries).toBe(TOO_MANY);
			const { problems } = await api.getJson<{
				problems: Array<{ code: string; node_id?: string; message: string }>;
			}>(`/orchestrations/${id}/preflight`);
			expect(problems).toContainEqual(
				expect.objectContaining({
					code: "retries_out_of_range",
					node_id: "a",
					message: MESSAGE("a"),
				}),
			);
			expect((await api.trigger(id)).status).toBe(400);
		});

		it("已经触发、前一个节点还在排队时版本里的值被改成超限：到这个节点时它以配置错误失败，没有派发，也不重试", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a" }, { id: "b", retries: 2 }));
			await (await connect()).disconnect();
			agents.length = 0;
			const runId = await api.triggerOk(id);
			await tamper(id, "b", TOO_MANY);
			await cp.restart();

			const agent = await connect();
			await agent.succeed(await agent.nextAssign(), { v: 1 });

			await eventually(async () => {
				const b = await api.node(runId, "b");
				expect(b.status).toBe("failed");
				expect(b.error).toEqual({ kind: "config_error", message: MESSAGE("b"), location: null });
			});
			expect((await api.node(runId, "a")).status).toBe("success");
			expect((await api.node(runId, "b")).attempts.map((t) => [t.attempt, t.status])).toEqual([
				[1, "failed"],
			]);
			await agent.expectNoAssign();
		});

		it("失败后要重试，但版本里的重试次数是超限的值：下一次尝试在派发时以配置错误结束（有限次，不循环）", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: 2 }));
			const first = await connect();
			const runId = await api.triggerOk(id);
			const assign = await first.nextAssign(); // 第一次尝试已经派发（升级前的运行）
			await first.started(assign);
			// 控制面停着的时候，把版本里的值改成超限；重启后 Agent 带着正在跑的任务重连，任务继续。
			await cp.restart(() => tamper(id, "a", TOO_MANY));
			agents.length = 0;
			const agent = await FakeAgent.connect(cp.grpcUrl, {
				name: "agent-a",
				runningTasks: [{ taskId: assign.taskId, attempt: assign.attempt, started: true }],
			});
			agents.push(agent);
			await agent.fail(assign, "探测失败", ErrorKind.NODE_ERROR);

			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
			const a = await api.node(runId, "a");
			expect(a.error).toEqual({ kind: "config_error", message: MESSAGE("a"), location: null });
			expect(a.attempts.map((t) => [t.attempt, t.status])).toEqual([
				[1, "failed"],
				[2, "failed"],
			]);
			await agent.expectNoAssign();
		});
	});

	describe("上限以内", () => {
		it("重试次数是上限的节点，失败后照常重试", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: NODE_RETRIES_MAX }));
			const agent = await connect();
			const runId = await api.triggerOk(id);
			await agent.fail(await agent.nextAssign(), "失败一", ErrorKind.NODE_ERROR);
			await agent.succeed(await agent.nextAssign(), { v: 1 });

			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
			expect((await api.node(runId, "a")).attempts.map((t) => t.attempt)).toEqual([1, 2]);
		});
	});
});
