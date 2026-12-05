import { afterEach, describe, expect, it } from "vitest";
import { queryRows, REF_P, sinkDocument } from "./support/assign-size-fixture.js";
import {
	connectPreparing,
	goodDocument,
	PARAMS,
	type Rig,
	startRig,
} from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

describe("派发各项上限：累计的整条消息大小、引用项、诊断各自封顶", () => {
	let rig: Rig;
	let agent: FakeAgent;

	afterEach(async () => {
		await agent?.disconnect();
		await rig?.close();
	});

	const drain = async (expected: number) => {
		const seen = [];
		for (let i = 0; i < expected; i++) seen.push(await agent.nextAssign({ timeoutMs: 10_000 }));
		return seen;
	};

	it("累计字节达到上限就结束这一批：每批至少一项，超出的部分接着派发", async () => {
		rig = await startRig({ limits: { contentBytes: 1_800 } });
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(sinkDocument([REF_P]), "sized");
		for (let i = 0; i < 6; i++) await rig.api.triggerOk(id, { p: "a".repeat(600), q: "q" });
		await agent.ready();
		await drain(6);
		await eventually(async () => expect(rig.rounds.reduce((n, s) => n + s.items, 0)).toBe(6));
		expect(rig.rounds.map((s) => s.items)).toEqual([2, 2, 2]);
		for (const round of rig.rounds) {
			expect(round.accountedBytes).toBe(round.l2Bytes);
			expect(round.accountedBytes).toBeGreaterThanOrEqual(1_800);
			expect(round.accountedBytes).toBeLessThan(2 * 1_800 + 2_000);
		}
		expect(rig.rounds.map((s) => s.continuation)).toEqual(["scheduled", "scheduled", "none"]);
	}, 60_000);

	it("一项就超过字节上限也照常处理：不会因此永远派不出去", async () => {
		rig = await startRig({ limits: { contentBytes: 10 } });
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(goodDocument("agent-a"), "single");
		for (let i = 0; i < 3; i++) await rig.api.triggerOk(id, PARAMS);
		await agent.ready();
		await drain(3);
		await eventually(async () => expect(rig.rounds.map((s) => s.items)).toEqual([1, 1, 1]));
	}, 60_000);

	it("引用项累计达到上限也结束这一批", async () => {
		rig = await startRig({ limits: { referenceItems: 0 } });
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(goodDocument("agent-a"), "refs");
		for (let i = 0; i < 3; i++) await rig.api.triggerOk(id, PARAMS);
		await agent.ready();
		await drain(3);
		await eventually(async () => expect(rig.rounds.map((s) => s.items)).toEqual([1, 1, 1]));
	}, 60_000);

	it("尝试数上限、字节上限、引用项上限都够大时，一批处理完全部", async () => {
		rig = await startRig();
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(goodDocument("agent-a"), "all");
		for (let i = 0; i < 6; i++) await rig.api.triggerOk(id, PARAMS);
		await agent.ready();
		await drain(6);
		await eventually(async () => expect(rig.rounds.map((s) => s.items)).toEqual([6]));
		expect(rig.rounds[0]?.continuation).toBe("none");
	}, 60_000);

	it("诊断扫描额度共用：额度用完之后后面的项只报没统计到的个数", async () => {
		const message = 100_000;
		const budget = 50_000;
		rig = await startRig({ limits: { messageBytes: message, diagnosticBytes: budget } });
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(
			sinkDocument([REF_P, REF_P, REF_P, REF_P]),
			"oversized",
		);
		const runs: string[] = [];
		for (let i = 0; i < 4; i++)
			runs.push(await rig.api.triggerOk(id, { p: "a".repeat(30_000), q: "q" }));
		await agent.ready();
		for (const run of runs) {
			await eventually(async () => expect((await rig.api.node(run, "sink")).status).toBe("failed"));
		}
		await agent.expectNoAssign();
		expect(rig.rounds.map((s) => s.items)).toEqual([4]);
		const [round] = rig.rounds;
		expect(round?.diagnosticSpent).toBeLessThanOrEqual(budget + 4096);
		const texts = (
			await queryRows<{ error_message: string }>(
				rig.cp.database.url,
				"select error_message from tasks where node_id = 'sink' order by queued_at, seq",
			)
		).map((r) => r.error_message);
		expect(texts).toHaveLength(4);
		expect(texts.every((t) => t.includes(`${message}`))).toBe(true);
		expect(texts.some((t) => t.includes("没有统计"))).toBe(true);
		expect(round?.l2Bytes).toBe(0);
	}, 60_000);
});
