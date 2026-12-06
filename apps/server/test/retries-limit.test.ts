// 节点的重试次数。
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

describe("节点的重试次数", () => {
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

	/** 改写已保存版本里某个节点的重试次数。 */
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
		it("保存：场景 1", async () => {
			const id = await api.createOrchestration("重试超限");
			const res = await api.post(`/orchestrations/${id}/versions`, {
				base_version: 0,
				document: scenario({ id: "a", retries: TOO_MANY, display_name: "重试很多次" }),
			});

			expect(res.status).toBe(400);
			const body = (await res.json()) as { error: { message: string } };
			expect(body.error.message).toContain(MESSAGE("重试很多次（a）"));
		});

		it("检查：场景 1", async () => {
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

		it("编辑：场景 1", async () => {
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

		it("保存：场景 2", async () => {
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

	describe("已保存版本中的重试次数", () => {
		it("已保存版本：场景 1", async () => {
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

		it("已保存版本：场景 2", async () => {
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

		it("已保存版本：场景 3", async () => {
			const id = await api.orchestrationWith(scenario({ id: "a", retries: 2 }));
			const first = await connect();
			const runId = await api.triggerOk(id);
			const assign = await first.nextAssign();
			await first.started(assign);
			// 重启控制面时改写版本。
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

	describe("重试", () => {
		it("重试：场景 1", async () => {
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
