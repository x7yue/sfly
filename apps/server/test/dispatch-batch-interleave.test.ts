import { afterEach, describe, expect, it } from "vitest";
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
import type { ManualClock } from "./support/manual-clock.js";

const KINDS = ["enqueue", "sweep", "cancel", "heartbeat", "result"] as const;
type Kind = (typeof KINDS)[number];

const permutations = <T>(items: readonly T[]): T[][] =>
	items.length <= 1
		? [[...items]]
		: items.flatMap((item, i) =>
				permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
			);

const seeded = (seed: number) => () => {
	seed = (seed * 1664525 + 1013904223) % 4294967296;
	return seed / 4294967296;
};

describe("批次边界上的事件交错：每个任务恰好一个终态，没有重复派发，没有遗留", () => {
	let rig: Rig;
	let agent: FakeAgent;

	afterEach(async () => {
		await agent?.disconnect();
		await rig?.close();
	});

	const queuedCount = async () =>
		Number(
			(
				await queryRows<{ n: string }>(
					rig.cp.database.url,
					"select count(*)::text as n from tasks where status = 'queued'",
				)
			)[0]?.n,
		);

	const play = async (events: Kind[]) => {
		rig = await startRig({ limits: { attempts: 1 } });
		agent = await connectPreparing(rig, "agent-a", 20);
		const id = await rig.api.orchestrationWith(goodDocument("agent-a"), "interleave");
		const runs: string[] = [];
		for (let i = 0; i < 4; i++) runs.push(await rig.api.triggerOk(id, PARAMS));
		const pending = [...events];
		let cancelledOnce = 0;
		const done: Promise<unknown>[] = [];
		const late: string[] = [];
		const held: Array<Awaited<ReturnType<FakeAgent["nextAssign"]>>> = [];
		rig.onRound.current = () => {
			const kind = pending.shift();
			if (kind === undefined) return;
			if (kind === "enqueue") done.push(rig.api.triggerOk(id, PARAMS).then((r) => late.push(r)));
			if (kind === "sweep") (rig.cp.clock as ManualClock).advance(1_000);
			if (kind === "cancel" && !cancelledOnce++) done.push(rig.api.cancelOk(runs[3] as string));
			if (kind === "heartbeat") done.push(agent.heartbeat());
			if (kind === "result" && held[0]) done.push(agent.succeed(held[0], {}));
		};
		const seen: string[] = [];
		const collecting = (async () => {
			for (;;) {
				const task = await agent.nextAssign({ timeoutMs: 800 }).catch(() => undefined);
				if (!task) return;
				held.push(task);
				seen.push(task.runId);
			}
		})();
		await agent.ready();
		await collecting;
		await Promise.all(done);
		await eventually(async () => expect(await queuedCount()).toBe(0));
		const mustSee = [...runs.slice(0, 3), ...late];
		const order = [...runs, ...late];
		expect(new Set(seen).size).toBe(seen.length);
		for (const run of mustSee) expect(seen).toContain(run);
		expect(seen).toEqual(order.filter((r) => seen.includes(r)));
		if (!seen.includes(runs[3] as string)) {
			expect((await rig.api.run(runs[3] as string)).status).toBe("cancelled");
		}
		const rows = await queryRows<{ n: string }>(
			rig.cp.database.url,
			"select count(*)::text as n from tasks where node_id = 'sink' group by run_id",
		);
		expect(rows.every((r) => r.n === "1")).toBe(true);
	};

	const rotations = KINDS.map((_, i) => [...KINDS.slice(i), ...KINDS.slice(0, i)]);
	const subset = [...rotations, ...rotations.map((order) => [...order].reverse())];
	const full = process.env.SFLY_FULL_INTERLEAVE === "1";

	it("固定的 10 个排列：5 类事件各自在每个批次边界上至少出现一次", async () => {
		for (const kind of KINDS) {
			for (let position = 0; position < KINDS.length; position++) {
				expect(subset.some((order) => order[position] === kind)).toBe(true);
			}
		}
		for (const order of subset) {
			await play(order);
			await agent.disconnect();
			await rig.close();
		}
	}, 120_000);

	it.skipIf(!full)(
		"5 类事件的全部 120 种排列（本地：SFLY_FULL_INTERLEAVE=1）",
		async () => {
			const all = permutations(KINDS);
			expect(all).toHaveLength(120);
			for (const order of all) {
				await play(order);
				await agent.disconnect();
				await rig.close();
			}
		},
		900_000,
	);

	it.skipIf(!full)(
		"固定种子的随机调度 40 次（本地：SFLY_FULL_INTERLEAVE=1）",
		async () => {
			const next = seeded(20261205);
			for (let i = 0; i < 40; i++) {
				const events = Array.from(
					{ length: 3 },
					() => KINDS[Math.floor(next() * KINDS.length)] as Kind,
				);
				await play(events);
				await agent.disconnect();
				await rig.close();
			}
		},
		900_000,
	);
});
