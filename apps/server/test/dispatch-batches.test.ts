import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../src/actor.js";
import { queryRows } from "./support/assign-size-fixture.js";
import {
	badDocument,
	connectPreparing,
	goodDocument,
	PARAMS,
	type Rig,
	startRig,
} from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";

const ATTEMPTS = 2;
const ACTOR: Actor = { name: "tester", via: null, userId: null, token: null };

interface Collected {
	taskId: string;
	runId: string;
}

async function drain(agent: FakeAgent, expected: number): Promise<Collected[]> {
	const tasks = [];
	for (let i = 0; i < expected; i++) tasks.push(await agent.nextAssign({ timeoutMs: 10_000 }));
	return tasks.map((t) => ({ taskId: t.taskId, runId: t.runId }));
}

describe("排队任务的接续派发：每个任务恰好处理一次，没有游标", () => {
	let rig: Rig;
	let agent: FakeAgent;

	beforeEach(async () => {
		rig = await startRig({ limits: { attempts: ATTEMPTS } });
	});
	afterEach(async () => {
		await agent?.disconnect();
		await rig.close();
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

	it("好任务和会失败的任务交错：每个都只处理一次，按入队顺序，最后没有遗留", async () => {
		agent = await connectPreparing(rig, "agent-a", 20);
		const good = await rig.api.orchestrationWith(goodDocument("agent-a"), "good");
		const bad = await rig.api.orchestrationWith(badDocument("agent-a"), "bad");
		const order = ["g", "g", "b", "g", "g", "b", "g", "g", "g", "b", "g", "g"];
		const runs: Array<{ kind: string; id: string }> = [];
		for (const kind of order) {
			runs.push({
				kind,
				id: await rig.api.triggerOk(kind === "g" ? good : bad, PARAMS),
			});
		}
		await agent.ready();
		const seen = await drain(agent, 9);
		expect(new Set(seen.map((s) => s.taskId)).size).toBe(9);
		expect(seen.map((s) => s.runId)).toEqual(runs.filter((r) => r.kind === "g").map((r) => r.id));
		for (const r of runs.filter((x) => x.kind === "b")) {
			await eventually(async () =>
				expect((await rig.api.node(r.id, "sink")).status).toBe("failed"),
			);
		}
		await agent.expectNoAssign();
		expect(await queuedCount()).toBe(0);
		const handled = rig.rounds.reduce((n, s) => n + s.items, 0);
		expect(handled).toBe(12);
		expect(rig.rounds.every((s) => s.items <= ATTEMPTS)).toBe(true);
		expect(rig.headCalls.count).toBe(rig.rounds.filter((s) => s.items > 0).length);
		expect(Math.max(...rig.pending)).toBe(1);
	}, 60_000);

	const sixRuns = async (name: string, slots: number) => {
		agent = await connectPreparing(rig, name, slots);
		const good = await rig.api.orchestrationWith(goodDocument(name), "good");
		const runs: string[] = [];
		for (let i = 0; i < 6; i++) runs.push(await rig.api.triggerOk(good, PARAMS));
		return { good, runs };
	};

	const atFirstBoundary = (action: () => Promise<unknown>) => {
		const done: Promise<unknown>[] = [];
		let first = true;
		rig.onRound.current = () => {
			if (!first) return;
			first = false;
			done.push(action());
		};
		return done;
	};

	it("第一批结束时入队的新任务被处理一次，排在已有的后面", async () => {
		const { good, runs } = await sixRuns("agent-a", 20);
		const late: string[] = [];
		const done = atFirstBoundary(async () => {
			late.push(await rig.api.triggerOk(good, PARAMS));
		});
		await agent.ready();
		const seen = await drain(agent, 7);
		await Promise.all(done);
		expect(new Set(seen.map((s) => s.taskId)).size).toBe(7);
		expect(seen.map((s) => s.runId)).toEqual([...runs, ...late]);
		await agent.expectNoAssign();
		expect(await queuedCount()).toBe(0);
	}, 60_000);

	it("第一批结束时取消一个还没轮到的排队任务：它不被处理，别的照常", async () => {
		const { runs } = await sixRuns("agent-a", 20);
		// 取消直接走引擎、在边界钩子里同步发起：取消进引擎互斥锁的先后决定它跟第 3 批谁先跑。
		// 走 HTTP 时这一段是网络往返，负载高（CI 2 核、3 个分片并行）时会晚于第 3 批的派发事件进锁，
		// 任务先被派出去再被取消，用例就偶发失败（#1344）。HTTP 路由另有测试覆盖。
		const done = atFirstBoundary(() => rig.cp.current.engine.cancel(runs[5] as string, ACTOR));
		await agent.ready();
		const seen = await drain(agent, 5);
		expect(await Promise.all(done)).toEqual([{ ok: true, force: false }]);
		expect(seen.map((s) => s.runId)).toEqual(runs.slice(0, 5));
		await agent.expectNoAssign();
		expect((await rig.api.run(runs[5] as string)).status).toBe("cancelled");
		expect(await queuedCount()).toBe(0);
	}, 60_000);

	it("第一批结束时来一次心跳：不重复派发，也不漏", async () => {
		const { runs } = await sixRuns("agent-a", 20);
		const done = atFirstBoundary(() => agent.heartbeat());
		await agent.ready();
		const seen = await drain(agent, 6);
		await Promise.all(done);
		expect(seen.map((s) => s.runId)).toEqual(runs);
		await agent.expectNoAssign();
		expect(Math.max(...rig.pending)).toBe(1);
		expect(rig.rounds.reduce((n, s) => n + s.items, 0)).toBe(6);
	}, 60_000);

	it("槽位用完就不接续；空出一个槽位之后恰好处理一次", async () => {
		await rig.close();
		rig = await startRig({ limits: { attempts: 1 } });
		const { good, runs } = await sixRuns("agent-a", 2);
		await agent.ready();
		const first = [await agent.nextAssign(), await agent.nextAssign()];
		await agent.expectNoAssign();
		const settled = () => {
			const before = rig.rounds.length;
			return new Promise<number>((resolve) => setTimeout(() => resolve(before), 300));
		};
		const count = await settled();
		expect(rig.rounds.length).toBe(count);
		expect(rig.rounds.map((s) => [s.items, s.continuation])).toEqual([
			[1, "scheduled"],
			[1, "none"],
		]);
		expect(rig.headCalls.count).toBe(2);

		await rig.api.triggerOk(good, PARAMS);
		await eventually(async () => expect(rig.rounds.length).toBe(3));
		expect(rig.rounds[2]?.items).toBe(0);
		expect(rig.headCalls.count).toBe(2);

		await agent.succeed(first[0] as never, {});
		const third = await agent.nextAssign();
		expect(third.runId).toBe(runs[2]);
		await agent.expectNoAssign();
		expect(rig.headCalls.count).toBe(3);
		expect(rig.rounds.at(-1)?.continuation).toBe("none");
	}, 60_000);

	it("一次只登记一个后续事件：每个中间的批次登记一次，后续事件执行时再要接续也能登记", async () => {
		await rig.close();
		rig = await startRig({ limits: { attempts: 1 } });
		const { runs } = await sixRuns("agent-a", 20);
		await agent.ready();
		const seen = await drain(agent, 6);
		expect(seen.map((s) => s.runId)).toEqual(runs);
		await eventually(async () => expect(rig.rounds.length).toBeGreaterThanOrEqual(6));
		expect(rig.pending.every((n) => n === 1)).toBe(true);
		expect(rig.rounds.filter((s) => s.continuation === "scheduled")).toHaveLength(5);
		expect(rig.pending).toHaveLength(5);
	}, 60_000);

	describe("处理过的项仍在排队（缺陷）时不空转", () => {
		it("不登记后续事件，限频日志只写一行，去掉缺陷之后下一个事件把剩下的派完", async () => {
			await rig.close();
			const errors: string[] = [];
			rig = await startRig({ limits: { attempts: 1 }, log: errors });
			agent = await connectPreparing(rig, "agent-a", 40);
			const good = await rig.api.orchestrationWith(goodDocument("agent-a"), "good");
			const bad = await rig.api.orchestrationWith(badDocument("agent-a"), "bad");
			const sinkQueued = (runId: string) =>
				eventually(async () =>
					expect(
						await queryRows(
							rig.cp.database.url,
							"select 1 from tasks where run_id = $1 and node_id = 'sink'",
							[runId],
						),
					).toHaveLength(1),
				);
			const runs: string[] = [];
			for (const scenario of [good, bad, good, good, good, good, good, good]) {
				const id = await rig.api.triggerOk(scenario, PARAMS);
				await sinkQueued(id);
				runs.push(id);
			}
			const stuckRow = await queryRows<{ id: string }>(
				rig.cp.database.url,
				"select id from tasks where run_id = $1 and node_id = 'sink'",
				[runs[1]],
			);
			rig.skipFail.current = (taskId) => taskId === stuckRow[0]?.id;
			await agent.ready();
			await eventually(async () => expect(rig.rounds.length).toBeGreaterThanOrEqual(1));
			const seen = [await agent.nextAssign()];
			await eventually(async () => expect(rig.rounds.length).toBeGreaterThanOrEqual(2));
			expect(rig.rounds.map((x) => x.continuation).slice(0, 2)).toEqual([
				"scheduled",
				"suppressed",
			]);
			expect(rig.pending).toHaveLength(1);
			const stuckLogs = () => errors.filter((e) => e.includes("仍在排队"));
			expect(stuckLogs()).toHaveLength(1);
			expect(stuckLogs()[0]).not.toContain("tester");

			const total = rig.rounds.length;
			for (let i = 0; i < 20; i++) await rig.api.triggerOk(good, PARAMS);
			await eventually(async () => expect(rig.rounds.length).toBeGreaterThanOrEqual(total + 20));
			expect(rig.pending).toHaveLength(1);
			expect(stuckLogs()).toHaveLength(1);

			for (let i = 0; i < 4; i++) {
				(rig.cp.clock as ManualClock).advance(20_000);
				await agent.heartbeat();
			}
			await rig.api.cancelOk(runs[7] as string);
			await eventually(async () => expect(stuckLogs()).toHaveLength(2));

			rig.skipFail.current = undefined;
			await rig.api.cancelOk(runs[6] as string);
			while (seen.length < 25) seen.push(await agent.nextAssign({ timeoutMs: 10_000 }));
			expect(new Set(seen.map((t) => t.taskId)).size).toBe(25);
			await agent.expectNoAssign();
			await eventually(async () => expect(await queuedCount()).toBe(0));
			expect((await rig.api.node(runs[1] as string, "sink")).status).toBe("failed");
		}, 60_000);
	});
});
