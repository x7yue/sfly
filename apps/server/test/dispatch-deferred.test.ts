// 提交之后没派发成的 Agent：之后一项一项补派，没做成的和还没轮到的留到下一轮，每台 Agent 每次只派一次。
import { describe, expect, it } from "vitest";
import type { AgentConnection, AgentHub } from "../src/agents/agent-hub.js";
import { type AgentRef, agentKey } from "../src/agents/agent-ref.js";
import type { Clock } from "../src/clock.js";
import { DEFAULT_DISPATCH_LIMITS } from "../src/engine/dispatch-limits.js";
import { type QueueDeps, QueueDispatcher } from "../src/engine/dispatch-queue.js";
import type { ChainDriver, Step } from "../src/engine/step.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";

const agentOf = (name: string): AgentRef => ({ project: DEFAULT_PROJECT, name });

/** 数据库报「繁忙」的错误（锁等待超时）。 */
const busyError = () => Object.assign(new Error("busy"), { code: "55P03" });

/** 派发一台 Agent 要走一次 `chain.step`；补派要走一次 `chain.event`。两者都按台记数。 */
function setup() {
	const steps = new Map<string, number>();
	const events: string[] = [];
	const failing = new Set<string>();
	const stepFailing = new Set<string>();
	let dispatcher: QueueDispatcher | undefined;
	let current: AgentRef | undefined;

	const chain = {
		async step() {
			const key = agentKey(current as AgentRef);
			steps.set(key, (steps.get(key) ?? 0) + 1);
			if (stepFailing.has(key)) throw busyError();
		},
		async event(handle: (step: Step) => Promise<void>) {
			const touched = new Set<AgentRef>();
			// 只用得上 `touchedAgents`。
			await handle({ touchedAgents: touched } as unknown as Step);
			for (const agent of touched) {
				const key = agentKey(agent);
				events.push(key);
				if (failing.has(key)) throw busyError();
				current = agent;
				await dispatcher?.dispatch(agent);
			}
		},
	} as unknown as ChainDriver;

	const connection = { ready: true, info: { slots: 4 } } as unknown as AgentConnection;
	const hub = {
		connection: () => connection,
		versionMismatch: () => false,
	} as unknown as AgentHub;
	const clock: Clock = { now: () => new Date(0) };
	const deps = {
		chain,
		hub,
		clock,
		limits: DEFAULT_DISPATCH_LIMITS,
		hooks: {},
		log: () => {},
	} as unknown as QueueDeps;
	dispatcher = new QueueDispatcher(deps);
	return {
		dispatcher,
		steps,
		events,
		failing,
		stepFailing,
		dispatch: async (agent: AgentRef) => {
			current = agent;
			await dispatcher?.dispatch(agent);
		},
	};
}

describe("提交之后没派发成的 Agent 的补派", () => {
	it("一台补派失败：它和没轮到的都留着，下一轮各派一次，再下一轮没有可派的", async () => {
		const t = setup();
		const [a, b, c] = ["a", "b", "c"].map(agentOf) as [AgentRef, AgentRef, AgentRef];
		t.stepFailing.add(agentKey(a));
		t.stepFailing.add(agentKey(b));
		t.stepFailing.add(agentKey(c));
		for (const agent of [a, b, c]) await t.dispatch(agent);
		t.stepFailing.clear();
		const before = new Map(t.steps);

		t.failing.add(agentKey(b));
		await expect(t.dispatcher.redispatchDeferred()).rejects.toMatchObject({ code: "55P03" });
		// a 已经补派；b 失败；c 没轮到。
		expect(t.events).toEqual([agentKey(a), agentKey(b)]);
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 1);
		expect(t.steps.get(agentKey(b))).toBe(before.get(agentKey(b)));
		expect(t.steps.get(agentKey(c))).toBe(before.get(agentKey(c)));

		t.failing.clear();
		await t.dispatcher.redispatchDeferred();
		for (const agent of [a, b, c]) {
			expect(t.steps.get(agentKey(agent))).toBe((before.get(agentKey(agent)) ?? 0) + 1);
		}

		const done = new Map(t.steps);
		await t.dispatcher.redispatchDeferred();
		expect(t.steps).toEqual(done);
	});

	it("补派再碰到繁忙：只有这一台再留到下一轮，其它已补派的不再派", async () => {
		const t = setup();
		const [a, b] = ["a", "b"].map(agentOf) as [AgentRef, AgentRef];
		t.stepFailing.add(agentKey(a));
		t.stepFailing.add(agentKey(b));
		for (const agent of [a, b]) await t.dispatch(agent);
		const before = new Map(t.steps);

		// 补派 a 时派发又碰到繁忙：a 留下，b 照常补派。
		t.stepFailing.delete(agentKey(b));
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 1);
		expect(t.steps.get(agentKey(b))).toBe((before.get(agentKey(b)) ?? 0) + 1);

		t.stepFailing.clear();
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 2);
		expect(t.steps.get(agentKey(b))).toBe((before.get(agentKey(b)) ?? 0) + 1);
	});
});
