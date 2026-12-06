// 运行节点输入总量：同一运行上同时到达的预留不会超出上限；派发停在预留之后时，同一运行上的取消和指标写入照常完成。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { randomUUID } from "node:crypto";
import { jsonBytes } from "@sfly/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import { recordTaskInputs } from "../src/engine/run-input-quota.js";
import type { Step } from "../src/engine/step.js";
import { withLiveStep } from "../src/engine/step-guard.js";
import { currentHold } from "../src/util/mutex.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE = { x: "y".repeat(50) };
const SIZE = jsonBytes(VALUE, 1000).bytes;

describe("同一运行上同时到达的预留", () => {
	let cp: TestControlPlane;
	let database: Database;
	let runId: string;
	let chain: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		runId = await api.triggerOk(
			await api.orchestrationWith(
				orchestration([[{ id: "entry", kind: "entry", params: [] }]], []),
			),
		);
		chain = (await api.run(runId)).chains[0]?.id as string;
		database = openDatabase(cp.database.url, () => {});
	});
	afterAll(async () => {
		await database?.close();
		await cp?.close();
	});

	/** 各开一个事务，同时预留。 */
	const together = async (limitBytes: number, count: number): Promise<boolean[]> => {
		const ids = Array.from({ length: count }, () => randomUUID());
		await database.db.insert(tasks).values(
			ids.map((id, i) => ({
				id,
				runId,
				chainInstanceId: chain,
				nodeId: `c${randomUUID()}${i}`,
				attempt: 1,
				projectId: "default" as never,
				status: "queued" as const,
				queuedAt: new Date(),
			})),
		);
		return Promise.all(
			ids.map((id) =>
				currentHold.run({ open: true }, () =>
					database.db.transaction((tx) =>
						withLiveStep(tx, () =>
							recordTaskInputs(
								{ tx, now: new Date() } as unknown as Step,
								{ id: runId },
								id,
								VALUE,
								{ limitBytes, outputLimitBytes: 1 << 30 },
							),
						),
					),
				),
			),
		);
	};

	it("计数的行还不存在时，两个各占一半以上的预留恰好一个成功", async () => {
		for (let round = 0; round < 20; round++) {
			await queryRows(cp.database.url, "delete from run_quotas where run_id = $1", [runId]);
			const results = await together(SIZE + 1, 2);
			expect(results.filter(Boolean)).toHaveLength(1);
		}
	});

	it("计数的行已经存在时，同时到达的预留合计不超过上限", async () => {
		for (let round = 0; round < 20; round++) {
			await queryRows(cp.database.url, "delete from run_quotas where run_id = $1", [runId]);
			expect((await together(10 * SIZE, 1)).every(Boolean)).toBe(true);
			const results = await together(5 * SIZE + 1, 8);
			expect(results.filter(Boolean)).toHaveLength(4);
			const [row] = await queryRows<{ n: string }>(
				cp.database.url,
				"select inputs_bytes::text as n from run_quotas where run_id = $1",
				[runId],
			);
			expect(Number(row?.n)).toBe(5 * SIZE);
		}
	});
});

describe("派发停在预留之后", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	/** 开着时，下一次预留之后的派发停在这里（`reached` 到达），直到 `release()`。 */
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
					"select inputs_bytes::text as n from run_quotas where run_id = $1",
					[runId],
				)
			)[0]?.n,
		);
	const chained = () =>
		orchestration(
			[[{ id: "entry", kind: "entry", params: [param("p")] }, echo("a"), echo("b")]],
			[],
		);

	it("同一运行上的取消：两边都完成，计数等于已派发的输入", async () => {
		const run = await api.triggerOk(await api.orchestrationWith(chained()), { p: "x" });
		const first = await agent.nextAssign();
		const before = await stalled();
		arm();
		const succeeded = agent.succeed(first);
		await gate.reached;
		const cancelled = api.cancel(run);
		await new Promise((r) => setTimeout(r, 300));
		gate.release();
		const [, res] = await Promise.all([succeeded, cancelled]);
		expect(res.status).toBe(200);
		const b = await agent.nextAssign();
		await agent.nextCancel();
		await agent.cancelled(b);
		await eventually(async () => expect((await api.run(run)).status).toBe("cancelled"));
		expect(await stalled()).toBe(before);
		const stored = await queryRows<{ n: string }>(
			cp.database.url,
			"select coalesce(sum(octet_length(inputs::text)), 0)::text as n from tasks where run_id = $1 and inputs is not null",
			[run],
		);
		expect(await used(run)).toBe(Number(stored[0]?.n));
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
		const next = agent.succeed(main);
		await gate.reached;
		agent.metrics(sub, [["tps", Math.floor(Date.now() / 1000), 5]]);
		const finished = agent.succeed(sub);
		await new Promise((r) => setTimeout(r, 300));
		gate.release();
		await Promise.all([next, finished]);
		expect(await stalled()).toBe(before);
		const c = await agent.nextAssign();
		expect(c.nodeId).toBe("c");
		expect(await used(run)).toBeGreaterThan(0);
	});
});
