// 提交之后没派发成的 Agent：之后一项一项补派，没做成的和还没轮到的留到下一轮，每台 Agent 每次只派一次。
// 失败一次退避得久一点（250ms × 2ⁿ，最多 5 秒，#646）；非连接类的错误带错误名和说明记一条日志。
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import type { AgentConnection, AgentHub } from "../src/agents/agent-hub.js";
import { type AgentRef, agentKey } from "../src/agents/agent-ref.js";
import { type Clock, systemClock } from "../src/clock.js";
import { DEFAULT_DISPATCH_LIMITS } from "../src/engine/dispatch-limits.js";
import { type QueueDeps, QueueDispatcher, retryBackoffMs } from "../src/engine/dispatch-queue.js";
import type { ChainDriver, Step } from "../src/engine/step.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";

const agentOf = (name: string): AgentRef => ({ project: DEFAULT_PROJECT, name });

/** 数据库报「繁忙」的错误。 */
const busyError = () => Object.assign(new Error("busy"), { code: "55P03" });
/** 不是连接类的错误（派发准备自己的缺陷）。 */
const brokenError = () => new TypeError("prepareAssign 里出了个错");

/** 按台记下派发和补派的次数。 */
function setup() {
	const steps = new Map<string, number>();
	const events: string[] = [];
	const failing = new Set<string>();
	const stepFailing = new Set<string>();
	const logs: string[] = [];
	const errors = new Map<string, () => Error>();
	let dispatcher: QueueDispatcher | undefined;
	let current: AgentRef | undefined;
	// 可推进的时钟：退避按它算。
	let time = 0;

	const chain = {
		async step() {
			const key = agentKey(current as AgentRef);
			steps.set(key, (steps.get(key) ?? 0) + 1);
			if (stepFailing.has(key)) throw (errors.get(key) ?? busyError)();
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
	// 只有退避看 `now()`；定时器用系统的（这个文件里不推进定时器）。
	const clock: Clock = { ...systemClock, now: () => new Date(time) };
	const deps = {
		chain,
		hub,
		clock,
		limits: DEFAULT_DISPATCH_LIMITS,
		hooks: {},
		log: (message: string) => logs.push(message),
	} as unknown as QueueDeps;
	dispatcher = new QueueDispatcher(deps);
	return {
		dispatcher,
		steps,
		events,
		failing,
		stepFailing,
		errors,
		logs,
		advance: (ms: number) => {
			time += ms;
		},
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
		// 第一次失败之后隔 250ms 才补派。
		t.advance(250);

		t.failing.add(agentKey(b));
		await expect(t.dispatcher.redispatchDeferred()).rejects.toMatchObject({ code: "55P03" });
		// a 已经补派；b 失败；c 没轮到。
		expect(t.events).toEqual([agentKey(a), agentKey(b)]);
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 1);
		expect(t.steps.get(agentKey(b))).toBe(before.get(agentKey(b)));
		expect(t.steps.get(agentKey(c))).toBe(before.get(agentKey(c)));

		// b 第二次失败，等 500ms；c 的还是第一次的，已经在等的位置。
		t.advance(500);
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
		t.advance(250);

		// 补派 a 时派发又碰到繁忙：a 留下，b 照常补派。
		t.stepFailing.delete(agentKey(b));
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 1);
		expect(t.steps.get(agentKey(b))).toBe((before.get(agentKey(b)) ?? 0) + 1);

		// a 第二次失败，等 500ms。
		t.advance(500);
		t.stepFailing.clear();
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe((before.get(agentKey(a)) ?? 0) + 2);
		expect(t.steps.get(agentKey(b))).toBe((before.get(agentKey(b)) ?? 0) + 1);
	});

	it("派发碰到不是连接类的错误：不抛，记下来带错误名和说明写一条日志，退避之后补派", async () => {
		const t = setup();
		const a = agentOf("a");
		t.stepFailing.add(agentKey(a));
		t.errors.set(agentKey(a), brokenError);

		// 事件已经提交，这次派发的准备出了错也不能让这次事件显示失败。
		await t.dispatch(a);
		expect(t.logs).toHaveLength(1);
		expect(t.logs[0]).toContain("Agent a");
		expect(t.logs[0]).toContain("第 1 次");
		expect(t.logs[0]).toContain("250 毫秒后");
		expect(t.logs[0]).toContain("TypeError");
		expect(t.logs[0]).toContain("prepareAssign 里出了个错");

		// 没到时间不补派。
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(1);

		t.advance(250);
		t.stepFailing.clear();
		t.errors.clear();
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(2);
	});

	it("drizzle 查询错误的参数（令牌哈希）不写进日志", async () => {
		// 真实的 drizzle 查询错误：message 是「Failed query: …」再加一行 `params: [...]`，这次查询的参数里就是令牌哈希。
		const tokenHash = "9f2c1ab7deadbeefcafe0123456789abcdef";
		const t = setup();
		const a = agentOf("a");
		t.stepFailing.add(agentKey(a));
		t.errors.set(
			agentKey(a),
			() =>
				new DrizzleQueryError(
					'insert into "tokens" ("token_hash") values ($1)',
					[tokenHash],
					Object.assign(new Error("duplicate key value violates unique constraint"), {
						code: "23505",
					}),
				),
		);

		await t.dispatch(a);
		// 日志只留 SQL：参数（令牌哈希、密钥……）不能出现（`safeError` 盯着这一条）。
		expect(t.logs).toHaveLength(1);
		expect(t.logs[0]).toContain("Failed query: insert");
		expect(t.logs[0]).not.toContain("params:");
		expect(t.logs[0]).not.toContain(tokenHash);
	});

	it("连续失败的间隔按 250、500、1000… 走，到 5 秒封顶", async () => {
		expect([1, 2, 3, 4, 5, 6, 10].map(retryBackoffMs)).toEqual([
			250, 500, 1_000, 2_000, 4_000, 5_000, 5_000,
		]);

		const t = setup();
		const a = agentOf("a");
		t.stepFailing.add(agentKey(a));
		await t.dispatch(a);
		// 第一次失败：250ms 之后才补。
		t.advance(249);
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(1);
		t.advance(1);
		// 补的时候又没做成：第二次失败，等 500ms。
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(2);
		t.advance(499);
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(2);
		t.advance(1);
		t.stepFailing.clear();
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(3);
	});

	it("结局不明（deferUnconfirmed）之后，周期扫描补派到这台 Agent，而且不重复记日志", async () => {
		const t = setup();
		const a = agentOf("a");
		t.dispatcher.deferUnconfirmed([a]);
		// 数据库那一层已经记过连接的错误，这里不再记。
		expect(t.logs).toEqual([]);

		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBeUndefined();
		t.advance(250);
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(1);
		expect(t.events).toEqual([agentKey(a)]);
	});

	it("连接类的错误不再单独记日志（数据库那一层已经记过）", async () => {
		const t = setup();
		const a = agentOf("a");
		t.stepFailing.add(agentKey(a));
		t.errors.set(agentKey(a), () =>
			Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" }),
		);
		await t.dispatch(a);
		expect(t.logs).toEqual([]);
		// 照样记下来补派。
		t.advance(250);
		t.stepFailing.clear();
		await t.dispatcher.redispatchDeferred();
		expect(t.steps.get(agentKey(a))).toBe(2);
	});
});
