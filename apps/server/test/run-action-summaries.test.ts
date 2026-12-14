// 按运行一次读出各任务的动作摘要（#530）：`GET /runs/:id/actions/summary` 一次查询读出这次运行里
// 每个任务（每次尝试）的摘要，`sfly run actions` 不再对每个任务各发一次请求。只列记录过动作的任务，
// 按任务排队（创建）的先后；名称、字段、失败原因按运行此刻的 secret 值打码，和逐个任务的摘要接口、
// 运行摘要的 failed_actions 同一个函数。
import { actionsApi, SECRET_MASK as MASK } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishBench } from "./support/focus-items.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

/** 后来才成为 secret 的值：入口参数 user 不是 secret，经参数映射传给子流程 subB 的 secret 参数 k 之后才是。 */
const LATE = "alice-late-value";

const lateDoc = () => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "user", type: "string" }] },
		{ id: "x1", kind: "async", params: {} },
		{ id: "subA", kind: "subflow_entry", name: "A", params: [] },
		{ id: "sa", kind: "package", package: "bench", node: "load" },
		{ id: "b", kind: "package", package: "bench", node: "probe" },
		{ id: "x2", kind: "async", params: { k: "${{ params.user }}" } },
		{
			id: "subB",
			kind: "subflow_entry",
			name: "B",
			params: [{ name: "k", type: "string", secret: true }],
		},
	],
	edges: [
		{ from: "entry", to: "x1", kind: "chain" },
		{ from: "x1", to: "b", kind: "chain" },
		{ from: "b", to: "x2", kind: "chain" },
		{ from: "x1", to: "subA", kind: "dispatch" },
		{ from: "subA", to: "sa", kind: "chain" },
		{ from: "x2", to: "subB", kind: "dispatch" },
	],
	packages: { bench: "1.0.0" },
});

describe("按运行读各任务的动作摘要", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		await publishBench(cp);
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	const batch = async (runId: string) => {
		const res = await cp.fetch(`/runs/${runId}/actions/summary`);
		return {
			res,
			body: res.status === 200 ? actionsApi.runSummary.response.parse(await res.json()) : null,
		};
	};
	const single = async (taskId: string) => {
		const res = await cp.fetch(`/tasks/${taskId}/actions/summary`);
		expect(res.status).toBe(200);
		return actionsApi.summary.response.parse(await res.json());
	};

	it("一次读出这次运行各任务的摘要，按任务排队先后，和逐个任务读的一样", async () => {
		const doc = orchestration(
			[[{ id: "entry", kind: "entry" }, echo("a"), echo("b"), echo("c")]],
			[],
		);
		const runId = await api.triggerOk(await api.orchestrationWith(doc));
		const tasks: AssignedTask[] = [];
		for (const index of [0, 1, 2]) {
			const task = await agent.nextAssign();
			tasks.push(task);
			agent.actionSummary(task, {
				total: index + 1,
				reported: index + 1,
				names: [
					{
						name: `阶段${index}`,
						total: index + 1,
						failed: 0,
						reported: index + 1,
						capped_ts: null,
						capped_mono: null,
					},
				],
			});
			await agent.sync();
			await agent.succeed(task);
		}

		const { res, body } = await batch(runId);
		expect(res.status).toBe(200);
		expect(body?.tasks.map((t) => t.task_id)).toEqual(tasks.map((t) => t.taskId));
		for (const entry of body?.tasks ?? [])
			expect(entry.summary).toEqual(await single(entry.task_id));
	});

	it("没有记录过动作的任务不在结果里", async () => {
		const doc = orchestration([[{ id: "entry", kind: "entry" }, echo("a"), echo("b")]], []);
		const runId = await api.triggerOk(await api.orchestrationWith(doc));
		const first = await agent.nextAssign();
		agent.actionSummary(first, {
			total: 1,
			reported: 1,
			names: [
				{ name: "阶段", total: 1, failed: 0, reported: 1, capped_ts: null, capped_mono: null },
			],
		});
		await agent.sync();
		await agent.succeed(first);
		const second = await agent.nextAssign();
		await agent.succeed(second);

		const { body } = await batch(runId);
		expect(body?.tasks.map((t) => t.task_id)).toEqual([first.taskId]);
	});

	it("运行不存在或 id 不成形时 404", async () => {
		expect((await batch("00000000-0000-4000-8000-0000000000ff")).res.status).toBe(404);
		expect((await cp.fetch("/runs/not-a-uuid/actions/summary")).status).toBe(404);
	});

	it("secret 参数由后建的子流程带进来时，按运行读的摘要也已打码", async () => {
		const runId = await api.triggerOk(await api.orchestrationWith(lateDoc()), { user: LATE });
		const first = await agent.nextAssign();
		const second = await agent.nextAssign();
		const [sa, b] = first.nodeId === "sa" ? [first, second] : [second, first];
		const action = {
			id: 1,
			name: `付款 ${LATE}`,
			fields: { 订单: LATE },
		};
		agent.actions(sa, [
			agent.actionStart(action.id, action.name, T0, { fields: action.fields }),
			agent.actionEnd(action.id, "failed", T0 + 5, { reason: `拒单：${LATE}` }),
		]);
		agent.actionSummary(sa, {
			total: 1,
			reported: 1,
			names: [
				{
					name: action.name,
					total: 1,
					failed: 1,
					reported: 1,
					capped_ts: null,
					capped_mono: null,
				},
			],
			recent_failed: [
				{
					...action,
					parent: null,
					depth: 0,
					...agent.stamp(T0),
					end_ts: T0 + 5,
					end_mono: agent.stamp(T0 + 5).mono,
					result: "failed" as const,
					reason: `拒单：${LATE}`,
				},
			],
		});
		await agent.sync();
		// b 结束让子流程 subB 创建，LATE 这时才成为 secret 值
		await agent.succeed(b);
		await eventually(async () =>
			expect((await api.run(runId)).chains.map((c) => c.chain_id)).toContain("subB"),
		);

		const { body } = await batch(runId);
		const entry = body?.tasks.find((t) => t.task_id === sa.taskId);
		expect(entry).toBeDefined();
		expect(JSON.stringify(entry)).not.toContain(LATE);
		expect(entry?.summary.names[0]?.name).toBe(`付款 ${MASK}`);
		expect(entry?.summary.recent_failed[0]?.fields).toEqual({ 订单: MASK });
		expect(entry?.summary.recent_failed[0]?.reason).toBe(`拒单：${MASK}`);
	});
});
