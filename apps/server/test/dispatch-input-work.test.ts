import { afterEach, describe, expect, it } from "vitest";
import { queryRows, REF_P, sinkDocument, taskRows } from "./support/assign-size-fixture.js";
import { connectPreparing, type Rig, startRig } from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

const ITEM_LIMIT = 10_000;
const MESSAGE_BYTES = 200_000;

describe("任务输入写入前的处理有上界：单项超过上限的任务以 config_error 失败，一轮的累计工作量到上限就收尾", () => {
	let rig: Rig;
	let agent: FakeAgent;

	afterEach(async () => {
		await agent?.disconnect();
		await rig?.close();
	});

	const start = async (limits: Record<string, number>, slots = 4) => {
		rig = await startRig({ limits: { messageBytes: MESSAGE_BYTES, ...limits } });
		agent = await connectPreparing(rig, "worker", slots);
		const id = await rig.api.orchestrationWith(
			{ ...sinkDocument([REF_P]), default_agent: "worker" },
			"sink",
		);
		return id;
	};

	it("单项的处理工作量超过上限：不派发、不记录输入、不发令牌，失败说明不含输入内容", async () => {
		const id = await start({ maskUnits: ITEM_LIMIT });
		const small = await rig.api.triggerOk(id, { p: "x".repeat(50), q: "q" });
		const large = await rig.api.triggerOk(id, { p: "y".repeat(2 * ITEM_LIMIT), q: "q" });
		await agent.ready();
		await eventually(async () => {
			expect((await rig.api.node(large, "sink")).status).toBe("failed");
			expect((await rig.api.node(small, "sink")).status).not.toBe("failed");
		});
		const task = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(task.runId).toBe(small);
		await agent.expectNoAssign();

		const node = await rig.api.node(large, "sink");
		expect(node.error?.kind).toBe("config_error");
		expect(node.error?.message).not.toContain("yyyy");
		const [row] = await taskRows(rig.cp.database.url, large, "sink");
		expect(row?.inputs).toBeNull();
		expect(
			await queryRows(rig.cp.database.url, "select 1 from api_tokens where task_id = $1", [
				row?.id,
			]),
		).toHaveLength(0);

		const stats = rig.rounds.find((s) => s.items > 0);
		expect(stats?.maskUnits).toBeGreaterThan(0);
		// 超限的那一项在访问它之前就停了，没有把整串字符都走一遍。
		expect(stats?.maskUnits ?? 0).toBeLessThan(ITEM_LIMIT + 2 * ITEM_LIMIT + 100);
	}, 60_000);

	it("按输入大小增长的额外处理：超过单项上限同样失败，没超过的计入这一轮的工作量", async () => {
		const id = await start({ maskUnits: ITEM_LIMIT });
		rig.onMask.current = (tally, inputs) => {
			const size = JSON.stringify(inputs).length;
			tally.units += size > 1_000 ? 10 * ITEM_LIMIT : 5;
		};
		const small = await rig.api.triggerOk(id, { p: "x".repeat(50), q: "q" });
		const large = await rig.api.triggerOk(id, { p: "y".repeat(2_000), q: "q" });
		await agent.ready();
		await eventually(async () => {
			expect((await rig.api.node(large, "sink")).status).toBe("failed");
		});
		expect((await rig.api.node(large, "sink")).error?.kind).toBe("config_error");
		const task = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(task.runId).toBe(small);
		await agent.expectNoAssign();
		const total = rig.rounds.reduce((n, s) => n + s.maskUnits, 0);
		expect(total).toBeGreaterThan(10 * ITEM_LIMIT);
	}, 60_000);

	it("一轮累计的处理工作量到上限就收尾：剩下的任务由后续的一轮接着处理，全部照常派发", async () => {
		const TASKS = 12;
		const EXTRA = 50_000;
		const id = await start({ postUnits: 8 * 4 * EXTRA, maskUnits: 10 * EXTRA }, TASKS + 4);
		rig.onMask.current = (tally) => {
			tally.units += EXTRA;
		};
		const runs: string[] = [];
		for (let i = 0; i < TASKS; i++) runs.push(await rig.api.triggerOk(id, { p: `v${i}`, q: "q" }));
		await agent.ready();
		const seen = new Set<string>();
		for (let i = 0; i < TASKS; i++) seen.add((await agent.nextAssign({ timeoutMs: 20_000 })).runId);
		expect(seen.size).toBe(TASKS);

		const rounds = rig.rounds.filter((s) => s.items > 0);
		expect(rounds.length).toBeGreaterThan(1);
		for (const round of rounds) {
			// 到上限之后至多再多处理一项，不会一口气处理完所有排队的任务。
			expect(round.items).toBeLessThanOrEqual(4);
			expect(round.maskUnits).toBeGreaterThanOrEqual(round.items * EXTRA);
		}
		expect(rounds[0]?.items).toBe(4);
		expect(rounds[0]?.continuation).toBe("scheduled");
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(TASKS);
	}, 60_000);
});
