// 运行节点结果总量：结果的预留停在写入之前时，同一运行上的取消和指标写入照常完成，没有新增的死锁。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { jsonBytes } from "@sfly/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const OUT = { v: "y".repeat(60) };
const SIZE = jsonBytes(OUT, 1000).bytes;
const EMPTY = jsonBytes({}, 1000).bytes;

describe("结果预留停在写入之前", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	/** 开着时，下一次预留之后停在这里（`reached` 到达），直到 `release()`。 */
	let gate: { reached: Promise<void>; release: () => void; hit: () => void; held: Promise<void> };
	let armed = false;

	const arm = () => {
		let hit = () => {};
		let release = () => {};
		const reached = new Promise<void>((resolve) => {
			hit = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		gate = { reached, release, hit, held };
		armed = true;
	};

	beforeAll(async () => {
		cp = await startTestControlPlane({
			dispatchHooks: {
				afterReserve: async () => {
					if (!armed) return;
					armed = false;
					gate.hit();
					await gate.held;
				},
			},
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
	});
	afterEach(() => gate?.release());
	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	const stalled = async () =>
		Number(
			(
				await queryRows<{ n: string }>(
					cp.database.url,
					"select deadlocks::text as n from pg_stat_database where datname = current_database()",
				)
			)[0]?.n,
		);
	const used = async (runId: string) =>
		Number(
			(
				await queryRows<{ n: string }>(
					cp.database.url,
					"select outputs_bytes::text as n from run_quotas where run_id = $1",
					[runId],
				)
			)[0]?.n,
		);

	it("同一运行上的取消：两边都完成，计数等于入口结果加已记下的节点结果", async () => {
		const doc = orchestration(
			[[{ id: "entry", kind: "entry", params: [param("p")] }, echo("a"), echo("b")]],
			[],
		);
		const run = await api.triggerOk(await api.orchestrationWith(doc), { p: "x" });
		const first = await agent.nextAssign();
		const before = await stalled();
		arm();
		const succeeded = agent.succeed(first, OUT);
		await gate.reached;
		const cancelled = api.cancel(run);
		await new Promise((r) => setTimeout(r, 300));
		gate.release();
		const [, res] = await Promise.all([succeeded, cancelled]);
		expect(res.status).toBe(200);
		const b = await agent.nextAssign();
		await agent.nextCancel();
		await agent.cancelled(b, "");
		await eventually(async () => expect((await api.run(run)).status).toBe("cancelled"));
		expect(await stalled()).toBe(before);
		expect(await used(run)).toBe(EMPTY + SIZE);
	});

	it("同一运行上的指标写入：两边都完成，指标照常写入", async () => {
		const doc = orchestration(
			[
				[{ id: "entry", kind: "entry", params: [] }, spawn("go"), echo("b"), echo("c")],
				[{ id: "sub", kind: "subflow_entry", name: "sub", params: [] }, echo("s")],
			],
			[["go", "sub"]],
		);
		const run = await api.triggerOk(await api.orchestrationWith(doc));
		const assigned = [await agent.nextAssign(), await agent.nextAssign()];
		const sub = assigned.find((t) => t.nodeId === "s") as (typeof assigned)[number];
		const main = assigned.find((t) => t.nodeId === "b") as (typeof assigned)[number];
		const before = await stalled();
		arm();
		const next = agent.succeed(main, OUT);
		await gate.reached;
		agent.metrics(sub, [["tps", Math.floor(Date.now() / 1000), 5]]);
		const finished = agent.succeed(sub, OUT);
		await new Promise((r) => setTimeout(r, 300));
		gate.release();
		await Promise.all([next, finished]);
		expect(await stalled()).toBe(before);
		expect((await agent.nextAssign()).nodeId).toBe("c");
		expect(await used(run)).toBeGreaterThanOrEqual(2 * SIZE);
	});
});
