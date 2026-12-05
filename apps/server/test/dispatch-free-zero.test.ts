import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DISPATCH_LIMITS } from "../src/engine/dispatch-limits.js";
import { queryRows } from "./support/assign-size-fixture.js";
import {
	connectPreparing,
	goodDocument,
	PARAMS,
	type Rig,
	startRig,
} from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

const QUEUED = 400;
const SLOTS = 2;

describe("槽位用满、大量任务在排队：不做多余的处理，空出一个槽位之后恰好派发一个", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig();
	});
	afterEach(async () => {
		await agent?.disconnect();
		await rig.close();
	});

	/** 排队任务里被处理过的行数。 */
	const touchedQueued = async () =>
		Number(
			(
				await queryRows<{ n: string }>(
					rig.cp.database.url,
					"select count(*)::text as n from tasks where status = 'queued' and xmax::text <> '0'",
				)
			)[0]?.n,
		);

	const queuedCount = async () =>
		Number(
			(
				await queryRows<{ n: string }>(
					rig.cp.database.url,
					"select count(*)::text as n from tasks where status = 'queued'",
				)
			)[0]?.n,
		);

	const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

	it("排队的任务很多、槽位用满：不处理；释放一个槽位之后恰好派发一个", async () => {
		agent = await connectPreparing(rig, "agent-a", SLOTS);
		const good = await rig.api.orchestrationWith(goodDocument("agent-a"), "good");
		await agent.ready();
		const runs: string[] = [];
		for (let i = 0; i < SLOTS; i++) runs.push(await rig.api.triggerOk(good, PARAMS));
		const running = [await agent.nextAssign(), await agent.nextAssign()];
		await agent.expectNoAssign();
		await settle();

		const before = {
			head: rig.headCalls.count,
			tokens: rig.work.tokens,
			encodes: rig.work.encodes,
			pending: rig.pending.length,
			rounds: rig.rounds.length,
		};
		expect(before.head).toBeGreaterThanOrEqual(SLOTS);
		expect(await touchedQueued()).toBe(0);

		for (let from = 0; from < QUEUED; from += 25) {
			const batch = await Promise.all(
				Array.from({ length: 25 }, () => rig.api.triggerOk(good, PARAMS)),
			);
			runs.push(...batch);
		}
		await eventually(async () => expect(await queuedCount()).toBe(QUEUED), 60_000);
		// 别的会触发派发的事件。
		for (let i = 0; i < 5; i++) await agent.heartbeat();
		await settle();

		expect(QUEUED).toBeGreaterThan(DEFAULT_DISPATCH_LIMITS.attempts * 10);
		expect(rig.rounds.length).toBeGreaterThan(before.rounds);
		for (const round of rig.rounds.slice(before.rounds)) {
			expect(round.items).toBe(0);
			expect(round.continuation).toBe("none");
			expect(round.accountedBytes).toBe(0);
			expect(round.l1Units).toBe(0);
			expect(round.inputsScanWork).toBe(0);
			expect(round.stringifyChars).toBe(0);
			expect(round.buildBytes).toBe(0);
			expect(round.l2Bytes).toBe(0);
			expect(round.maskUnits).toBe(0);
		}
		expect(rig.headCalls.count).toBe(before.head);
		expect(rig.work.tokens).toBe(before.tokens);
		expect(rig.work.encodes).toBe(before.encodes);
		expect(rig.pending.length).toBe(before.pending);
		expect(await touchedQueued()).toBe(0);
		expect(await queuedCount()).toBe(QUEUED);
		await agent.expectNoAssign();

		// 释放一个槽位：派发入队最早的一个。
		const afterFree = rig.rounds.length;
		const [oldest] = await queryRows<{ run_id: string }>(
			rig.cp.database.url,
			"select run_id from tasks where status = 'queued' order by queued_at, seq limit 1",
		);
		await agent.succeed(running[0] as never, {});
		const next = await agent.nextAssign({ timeoutMs: 10_000 });
		expect(next.runId).toBe(oldest?.run_id);
		await agent.expectNoAssign();
		await settle();
		expect(rig.headCalls.count).toBe(before.head + 1);
		expect(rig.work.tokens).toBe(before.tokens + 1);
		expect(rig.work.encodes).toBe(before.encodes + 1);
		const rounds = rig.rounds.slice(afterFree);
		expect(rounds.reduce((n, s) => n + s.items, 0)).toBe(1);
		expect(rounds.every((s) => s.continuation === "none")).toBe(true);
		expect(rig.pending.length).toBe(before.pending);
		expect(await queuedCount()).toBe(QUEUED - 1);
		// 这一次确实处理了队首的几行。
		const touched = await touchedQueued();
		expect(touched).toBeGreaterThan(0);
		expect(touched).toBeLessThanOrEqual(DEFAULT_DISPATCH_LIMITS.attempts + 1);
	}, 180_000);
});
