// 切入点 A：跨场景的运行列表（运行记录页，契约 runListApi）。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { runListApi } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Node = Record<string, unknown> & { id: string };

const echo = (id: string): Node => ({ id, kind: "package", package: "stub", node: "echo" });
const entry: Node = { id: "entry", kind: "entry", params: [] };

/** 由若干条链组成的场景文档：每条链按顺序排列（第一个是起点）；dispatch 为 [异步任务节点, 子流程入口]。 */
function orchestration(chains: Node[][], dispatch: Array<[string, string]> = []) {
	return {
		default_agent: "agent-a",
		nodes: chains.flat(),
		edges: [
			...chains.flatMap((c) =>
				c.slice(1).map((n, i) => ({ from: c[i]?.id, to: n.id, kind: "chain" })),
			),
			...dispatch.map(([from, to]) => ({ from, to, kind: "dispatch" })),
		],
		packages: { stub: "1.0.0" },
	};
}

describe("跨场景的运行列表", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let clock: ManualClock;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		clock = cp.clock as ManualClock;
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	async function list(query = "") {
		const res = await api.get(`/projects/default/runs${query}`);
		expect(res.status, await res.clone().text()).toBe(200);
		return runListApi.list.response.parse(await res.json());
	}

	/** 触发后把主链上的节点依次做完（最后一个按 last 处理）。 */
	async function runToEnd(
		scenarioId: string,
		nickname: string,
		last: (task: AssignedTask) => Promise<unknown> = (t) => agent.succeed(t),
	): Promise<string> {
		const res = await api.trigger(scenarioId, {}, nickname);
		expect(res.status).toBe(201);
		const { id } = (await res.json()) as { id: string };
		const a = await agent.nextAssign();
		await agent.succeed(a);
		await last(await agent.nextAssign());
		return id;
	}

	it("列出所有场景的运行，从新到旧，带场景名称、版本、触发人与各链节点状态", async () => {
		const checkout = await api.orchestrationWith(
			orchestration([[entry, echo("a"), echo("b")]]),
			"结账回归",
		);
		const login = await api.orchestrationWith(
			orchestration([[entry, echo("a"), echo("b")]]),
			"登录",
		);
		await api.saveVersion(login, orchestration([[entry, echo("a"), echo("b")]]));

		const first = await runToEnd(checkout, "小红");
		clock.advance(60_000);
		const second = await runToEnd(login, "小明", (t) => agent.fail(t, "断言失败"));
		clock.advance(60_000);
		const third = await api.triggerOk(login);
		await agent.nextAssign();

		const body = await list();
		expect(body.runs.map((r) => r.id)).toEqual([third, second, first]);
		expect(body.counts).toEqual({ running: 1, success: 1, failed: 1, cancelled: 0 });
		expect(body.runs[2]).toMatchObject({
			orchestration_id: checkout,
			orchestration_name: "结账回归",
			orchestration_version: 1,
			status: "success",
			cancelling: false,
			triggered_by: "小红",
			started_at: "2026-01-01T00:00:00.000Z",
			ended_at: "2026-01-01T00:00:00.000Z",
			active_nodes: [],
			failures: [],
		});
		expect(body.runs[2]?.chains).toEqual([
			{
				id: expect.any(String),
				chain_id: "entry",
				subflow: false,
				status: "success",
				nodes: [
					{ node_id: "entry", status: "success" },
					{ node_id: "a", status: "success" },
					{ node_id: "b", status: "success" },
				],
			},
		]);
		// 失败节点与运行在同一项里给出。
		expect(body.runs[1]).toMatchObject({
			orchestration_name: "登录",
			orchestration_version: 2,
			status: "failed",
			triggered_by: "小明",
			failures: [{ chain_id: "entry", subflow: false, node_id: "b" }],
		});
		expect(body.runs[0]).toMatchObject({
			status: "running",
			ended_at: null,
			active_nodes: [
				{ node_id: "a", status: "running", attempt: 1, agent: "agent-a", progress: null },
			],
		});
	});

	it("按状态、场景、运行编号前缀与触发人筛选；计数只按场景与关键字筛选", async () => {
		const checkout = await api.orchestrationWith(
			orchestration([[entry, echo("a"), echo("b")]]),
			"结账回归",
		);
		const login = await api.orchestrationWith(
			orchestration([[entry, echo("a"), echo("b")]]),
			"登录",
		);
		const ok = await runToEnd(checkout, "Alice");
		const failed = await runToEnd(checkout, "bob", (t) => agent.fail(t));
		const other = await runToEnd(login, "alice.w");

		const failedOnly = await list("?status=failed");
		expect(failedOnly.runs.map((r) => r.id)).toEqual([failed]);
		expect(failedOnly.counts).toEqual({ running: 0, success: 2, failed: 1, cancelled: 0 });

		const ofCheckout = await list(`?orchestration_id=${checkout}`);
		expect(new Set(ofCheckout.runs.map((r) => r.id))).toEqual(new Set([ok, failed]));
		expect(ofCheckout.counts).toEqual({ running: 0, success: 1, failed: 1, cancelled: 0 });

		// 触发人：包含、不区分大小写。
		const byAlice = await list("?q=ALICE");
		expect(new Set(byAlice.runs.map((r) => r.id))).toEqual(new Set([ok, other]));
		expect(byAlice.counts).toEqual({ running: 0, success: 2, failed: 0, cancelled: 0 });

		// 运行编号：前缀匹配。
		const byId = await list(`?q=${failed.slice(0, 8)}`);
		expect(byId.runs.map((r) => r.id)).toEqual([failed]);
		expect((await list(`?q=${failed.slice(4, 12)}`)).runs).toEqual([]);

		// 通配符按字面匹配。
		expect((await list("?q=%25")).runs).toEqual([]);

		const combined = await list(`?orchestration_id=${checkout}&q=alice&status=success`);
		expect(combined.runs.map((r) => r.id)).toEqual([ok]);

		// 空参数等于没给。
		expect((await list("?status=&orchestration_id=&q=")).runs).toHaveLength(3);
		expect((await list("?limit=2")).runs).toHaveLength(2);
	});

	it("进行中的运行给出进行中的节点与进度、失败的子流程与取消中标记", async () => {
		const scenario = await api.orchestrationWith(
			orchestration(
				[
					[entry, { id: "spawn", kind: "async", params: {} }, echo("main")],
					[{ id: "sub", kind: "subflow_entry", name: "sub", params: [] }, echo("c")],
				],
				[["spawn", "sub"]],
			),
			"带子流程",
		);
		const runId = await api.triggerOk(scenario);
		const tasks: Record<string, AssignedTask> = {};
		for (let i = 0; i < 2; i++) {
			const task = await agent.nextAssign();
			tasks[task.nodeId] = task;
		}
		agent.progress(tasks.main as AssignedTask, 3, 10, "第 3 步");
		await agent.fail(tasks.c as AssignedTask);

		await eventually(async () => {
			const [run] = (await list()).runs;
			expect(run?.active_nodes).toEqual([
				{
					chain_instance_id: expect.any(String),
					node_id: "main",
					status: "running",
					attempt: 1,
					agent: "agent-a",
					started_at: "2026-01-01T00:00:00.000Z",
					progress: { current: 3, total: 10 },
				},
			]);
		});
		const [item] = (await list()).runs;
		expect(item).toMatchObject({ id: runId, status: "running", cancelling: false });
		expect(item?.chains.map((c) => [c.chain_id, c.subflow, c.status])).toEqual([
			["entry", false, "running"],
			["sub", true, "failed"],
		]);
		const sub = item?.chains[1];
		expect(item?.failures).toEqual([
			{
				chain_instance_id: sub?.id,
				chain_id: "sub",
				subflow: true,
				subflow_name: "sub",
				node_id: "c",
				// 失败原因的一行（#812）：假 Agent 报的失败信息。
				headline: "boom",
			},
		]);
		expect(item?.active_nodes[0]?.chain_instance_id).toBe(item?.chains[0]?.id);

		await api.cancelOk(runId);
		const [cancelling] = (await list()).runs;
		expect(cancelling).toMatchObject({ status: "running", cancelling: true });
	});

	it("失败的链按失败的先后排：子流程里先失败、主链后失败时，第一项是子流程（与控制台、运行通知的「第一个失败的节点」一致）", async () => {
		const scenario = await api.orchestrationWith(
			orchestration(
				[
					[entry, { id: "spawn", kind: "async", params: {} }, echo("main")],
					[{ id: "sub", kind: "subflow_entry", name: "sub", params: [] }, echo("c"), echo("d")],
				],
				[["spawn", "sub"]],
			),
			"两条链都失败",
		);
		const runId = await api.triggerOk(scenario);
		const tasks: Record<string, AssignedTask> = {};
		for (let i = 0; i < 2; i++) {
			const task = await agent.nextAssign();
			tasks[task.nodeId] = task;
		}
		await agent.fail(tasks.c as AssignedTask);
		clock.advance(1000);
		await agent.fail(tasks.main as AssignedTask);
		await eventually(async () => expect((await list()).runs[0]?.status).toBe("failed"));

		const [item] = (await list()).runs;
		expect(item?.failures.map((f) => [f.chain_id, f.node_id])).toEqual([
			["sub", "c"],
			["entry", "main"],
		]);
		const ended = (await api.getJson("/projects/default/dashboard")) as {
			recent_ended: Array<{ id: string; failure?: { node_id: string } }>;
		};
		expect(ended.recent_ended.find((r) => r.id === runId)?.failure?.node_id).toBe("c");
	});

	it("失败的链带上失败原因的一行：先整段按 secret 值打码再取一行、截到 500 个字符，截断不露出 secret 值的前半截；没有失败节点的链没有（#812）", async () => {
		const SECRET = "fake-secret-812-abcdef";
		const scenario = await api.orchestrationWith(
			orchestration([
				[
					{
						id: "entry",
						kind: "entry",
						params: [{ name: "token", type: "string", secret: true, required: true }],
					},
					echo("load"),
				],
			]),
			"带 secret 的失败",
		);
		const failWith = async (message: string) => {
			const res = await api.trigger(scenario, { token: SECRET }, "tester");
			expect(res.status, await res.clone().text()).toBe(201);
			const { id } = (await res.json()) as { id: string };
			await agent.fail(await agent.nextAssign(), message);
			await eventually(async () =>
				expect((await list()).runs.find((r) => r.id === id)?.status).toBe("failed"),
			);
			return (await list()).runs.find((r) => r.id === id);
		};

		// 第一行有 secret 值，行首有异常的模块路径；第二行之后（堆栈）不进这一行。
		const masked = await failWith(
			`sfly_std.errors.LoadFailed: 下单被拒：token=${SECRET} 无效\nTraceback (most recent call last):\n  ${SECRET}`,
		);
		expect(masked?.failures.map((f) => [f.node_id, f.headline])).toEqual([
			["load", "LoadFailed: 下单被拒：token=****** 无效"],
		]);

		// secret 值跨在第 500 个字符上：先打码再截断，结果里没有它的任何一截。
		const straddling = await failWith(`${"x".repeat(495)}${SECRET} 之后的文字`);
		const line = straddling?.failures[0]?.headline ?? "";
		expect([...line]).toHaveLength(500);
		expect(line.startsWith("x".repeat(495))).toBe(true);
		expect(line).not.toContain(SECRET.slice(0, 4));

		// 没有错误信息：没有这一行。
		const empty = await failWith("");
		expect(empty?.failures[0]?.headline).toBeNull();
	});

	it("进行中的节点带上尝试号、Agent 与开始时间：准备中没有开始时间，重试后是新一次尝试", async () => {
		const scenario = await api.orchestrationWith(
			orchestration([[entry, { ...echo("a"), retries: 1 }]]),
		);
		const runId = await api.triggerOk(scenario);
		const activeNode = async () => {
			const item = (await list()).runs.find((r) => r.id === runId);
			expect(item?.active_nodes).toHaveLength(1);
			return item?.active_nodes[0];
		};

		const first = await agent.nextAssign({ start: false });
		await eventually(async () =>
			expect(await activeNode()).toMatchObject({
				node_id: "a",
				status: "dispatched",
				attempt: 1,
				agent: "agent-a",
				started_at: null,
			}),
		);

		clock.advance(2000);
		await agent.started(first);
		await eventually(async () =>
			expect(await activeNode()).toMatchObject({
				status: "running",
				attempt: 1,
				started_at: clock.now().toISOString(),
			}),
		);

		// 第一次尝试失败后重试：开始时间是最后一次尝试的，第二次还没开始时为 null。
		clock.advance(2000);
		await agent.fail(first);
		const second = await agent.nextAssign({ start: false });
		expect(second.attempt).toBe(2);
		await eventually(async () =>
			expect(await activeNode()).toMatchObject({
				status: "dispatched",
				attempt: 2,
				started_at: null,
			}),
		);
		clock.advance(2000);
		await agent.started(second);
		await eventually(async () =>
			expect(await activeNode()).toMatchObject({
				status: "running",
				attempt: 2,
				started_at: clock.now().toISOString(),
			}),
		);

		// 成功后不再是进行中的节点。
		await agent.succeed(second);
		await eventually(async () => {
			const item = (await list()).runs.find((r) => r.id === runId);
			expect(item?.status).toBe("success");
			expect(item?.active_nodes).toEqual([]);
		});
	});

	it("停止子流程节点等子流程结束时也是进行中的节点：状态 waiting，没有 Agent，开始时间是它开始等的时刻", async () => {
		const scenario = await api.orchestrationWith(
			orchestration(
				[
					[
						entry,
						{ id: "spawn", kind: "async", params: {} },
						echo("load"),
						{ id: "stop", kind: "stop_subflow", subflow: "mon" },
					],
					[{ id: "mon", kind: "subflow_entry", name: "监控", params: [] }, echo("watch")],
				],
				[["spawn", "mon"]],
			),
		);
		const runId = await api.triggerOk(scenario);
		const tasks: Record<string, AssignedTask> = {};
		for (let i = 0; i < 2; i++) {
			const task = await agent.nextAssign();
			tasks[task.nodeId] = task;
		}
		clock.advance(3000);
		const stopStart = clock.now();
		await agent.succeed(tasks.load as AssignedTask);
		// 停止子流程节点通知 Agent 终止 watch 后进入等待；watch 还没上报，仍在运行。
		expect((await agent.nextCancel()).taskId).toBe(tasks.watch?.taskId);

		await eventually(async () => {
			const item = (await list()).runs.find((r) => r.id === runId);
			expect(item?.active_nodes.map((n) => n.node_id).sort()).toEqual(["stop", "watch"]);
			expect(item?.active_nodes.find((n) => n.node_id === "stop")).toEqual({
				chain_instance_id: expect.any(String),
				node_id: "stop",
				status: "waiting",
				attempt: 1,
				agent: null,
				started_at: stopStart.toISOString(),
				progress: null,
			});
			expect(item?.active_nodes.find((n) => n.node_id === "watch")).toMatchObject({
				status: "running",
				agent: "agent-a",
			});
		});
	});

	it("排队中的节点给出它在等的 Agent，没有开始时间", async () => {
		const busy = await FakeAgent.connect(cp.grpcUrl, { name: "agent-busy", slots: 1 });
		try {
			const scenario = await api.orchestrationWith({
				...orchestration([[entry, echo("a"), echo("b")]]),
				default_agent: "agent-busy",
			});
			const runId = await api.triggerOk(scenario);
			await busy.nextAssign();
			const second = await api.triggerOk(scenario);

			await eventually(async () => {
				const runs = (await list()).runs;
				expect(runs.find((r) => r.id === runId)?.active_nodes).toMatchObject([
					{ node_id: "a", status: "running", agent: "agent-busy" },
				]);
				expect(runs.find((r) => r.id === second)?.active_nodes).toEqual([
					expect.objectContaining({
						node_id: "a",
						status: "queued",
						attempt: 1,
						agent: "agent-busy",
						started_at: null,
					}),
				]);
			});
		} finally {
			await busy.disconnect();
		}
	});

	it("按触发人精确筛（triggered_by）、只按编号前缀筛（id_prefix）：q 把昵称里的文字也当关键字，这两个不会", async () => {
		const checkout = await api.orchestrationWith(
			orchestration([[entry, echo("a"), echo("b")]]),
			"结账回归",
		);
		const ok = await runToEnd(checkout, "Alice");
		const failed = await runToEnd(checkout, "bob", (t) => agent.fail(t));
		const other = await runToEnd(checkout, "alice.w");
		// 昵称恰好就是另一个运行的编号前缀。
		const prefix = failed.slice(0, 8);
		const lookalike = await runToEnd(checkout, prefix);

		// 触发人：昵称整个相等，区分大小写；`alice` 不是 `Alice`，也不是 `alice.w`。
		expect((await list("?triggered_by=Alice")).runs.map((r) => r.id)).toEqual([ok]);
		expect((await list("?triggered_by=alice.w")).runs.map((r) => r.id)).toEqual([other]);
		expect((await list("?triggered_by=alice")).runs).toEqual([]);
		// 同一个人的运行从新到旧，limit=1 就是他最近的一次。
		clock.advance(60_000);
		const second = await runToEnd(checkout, "Alice");
		expect((await list("?triggered_by=Alice&limit=1")).runs.map((r) => r.id)).toEqual([second]);

		// 编号前缀：只看编号，不看昵称；不分大小写。
		expect((await list(`?id_prefix=${prefix}`)).runs.map((r) => r.id)).toEqual([failed]);
		expect((await list(`?id_prefix=${prefix.toUpperCase()}`)).runs.map((r) => r.id)).toEqual([
			failed,
		]);
		expect((await list(`?id_prefix=${failed}`)).runs.map((r) => r.id)).toEqual([failed]);
		expect((await list(`?q=${prefix}`)).runs.map((r) => r.id).sort()).toEqual(
			[failed, lookalike].sort(),
		);
		expect((await list(`?triggered_by=${prefix}`)).runs.map((r) => r.id)).toEqual([lookalike]);

		// 和别的筛选、计数：计数也只算筛选之后的运行。
		const mine = await list(`?triggered_by=bob&orchestration_id=${checkout}`);
		expect(mine.runs.map((r) => r.id)).toEqual([failed]);
		expect(mine.counts).toEqual({ running: 0, success: 0, failed: 1, cancelled: 0 });
		// 空参数等于没给。
		expect((await list("?triggered_by=&id_prefix=")).runs).toHaveLength(5);
	});

	it("查询参数不符合契约时返回 400", async () => {
		for (const query of [
			"?status=done",
			"?orchestration_id=nope",
			"?limit=0",
			"?id_prefix=xyz",
			"?id_prefix=%25",
		]) {
			const res = await api.get(`/projects/default/runs${query}`);
			expect(res.status, query).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				"invalid_request",
			);
		}
	});
});
