// 停止子流程节点和链实例账本（engine/run-chains.ts）：停止写 `chain_instances.stop_task_id` 时，账本里这一行也要跟着记。
// 测试里每一步提交之前核对账本和库（SFLY_VERIFY_RUN_CHAINS）。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { chainOf, echo, type Node, orchestration, spawn, statuses } from "./support/chains.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });
const entry = (id = "entry"): Node => ({ id, kind: "entry", params: [] });
const subflowEntry = (id: string, name = id): Node => ({
	id,
	kind: "subflow_entry",
	name,
	params: [],
});

describe("停止子流程节点：链实例账本", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	/** 依次收下 n 个派发，按节点 ID 返回。 */
	async function assigns(n: number): Promise<Record<string, AssignedTask>> {
		const out: Record<string, AssignedTask> = {};
		for (let i = 0; i < n; i++) {
			const task = await agent.nextAssign();
			out[task.nodeId] = task;
		}
		return out;
	}

	it("上一个子流程结束的同一步里接着停止下一个子流程：先停的结束时账本已经建好，后停的那一行（停止任务）也记进账本，提交之前和库对得上", async () => {
		// 测试里每一步提交之前核对链实例账本和库（SFLY_VERIFY_RUN_CHAINS）：stop1 等 a 结束，a 的最后一个任务上报取消
		// 的那一步里 a 结束（读库建账本），stop1 成功，主链接着执行 stop2 停止 b；b 还有任务在 Agent 上，停止后仍是运行中，
		// 只有 stop_task_id 变了。账本不记这一行就和库对不上，整步回滚。
		const id = await api.orchestrationWith(
			orchestration(
				[
					[
						entry(),
						spawn("spawn-a"),
						spawn("spawn-b"),
						echo("load"),
						stop("stop1", "sub-a"),
						stop("stop2", "sub-b"),
						echo("cleanup"),
					],
					[subflowEntry("sub-a"), echo("watch-a")],
					[subflowEntry("sub-b"), echo("watch-b")],
				],
				[
					["spawn-a", "sub-a"],
					["spawn-b", "sub-b"],
				],
			),
		);
		const runId = await api.triggerOk(id);
		const first = await assigns(3);
		await agent.succeed(first.load as AssignedTask);
		expect((await agent.nextCancel()).taskId).toBe((first["watch-a"] as AssignedTask).taskId);
		await agent.cancelled(first["watch-a"] as AssignedTask);
		// 这一步 a 结束、stop1 成功、stop2 开始停止 b：向 b 的任务发取消。
		expect((await agent.nextCancel()).taskId).toBe((first["watch-b"] as AssignedTask).taskId);
		let run = await api.run(runId);
		expect(statuses(chainOf(run, "entry"))).toMatchObject({
			stop1: "success",
			stop2: "waiting",
			cleanup: "pending",
		});
		await agent.cancelled(first["watch-b"] as AssignedTask);
		const cleanup = await agent.nextAssign();
		expect(cleanup.nodeId).toBe("cleanup");
		await agent.succeed(cleanup);
		run = await api.run(runId);
		expect(run.status).toBe("success");
	});
});
