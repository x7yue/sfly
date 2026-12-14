// 读不到数据库的那一段过后顺延租约（#646 第 3 条）：断连期间判不了到期，恢复后不能按断连前的时刻清算——
// 那会把断连期间到期的租约整批判成失联。
// 「数据库整体不可用一小段时间再恢复」用 PgProxy：outage() 掐断所有连接、不再接受新的（数据库重启时的样子），
// recover() 在同一个端口上重新监听；stall() 接受连接但一直不转发（数据库卡住：借不到连接、每轮扫描都以
// BorrowTimeoutError 失败）。时间只由手动时钟推进；扫描每 20 毫秒跑一次（test-control-plane.ts 的 sweepIntervalMs）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient, type RunView } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { PgProxy } from "./support/pg-proxy.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;
/** 控制面默认的任务租约：30 秒。 */
const LEASE = 30 * SECOND;
/** 等扫描跑过几轮（每 20 毫秒一轮）。 */
const SWEEPS = 150;

type Node = Record<string, unknown> & { id: string };

/** 由若干条链组成的编排（第一个节点是起点）；没写 kind 的是 stub/echo 包节点。 */
function orchestration(chains: Node[][]) {
	const nodes = chains.map((c) =>
		c.map((n) => (n.kind ? n : { kind: "package", package: "stub", node: "echo", ...n })),
	);
	return {
		default_agent: "agent-a",
		nodes: nodes.flat(),
		edges: nodes.flatMap((c) =>
			c.slice(1).map((n, i) => ({ from: c[i]?.id, to: n.id, kind: "chain" })),
		),
		packages: { stub: "1.0.0" },
	};
}

/** 入口节点 + 若干节点串成的单链。 */
const chain = (nodes: Node[]) =>
	orchestration([[{ id: "entry", kind: "entry", params: [] }, ...nodes]]);

const statuses = (run: RunView) =>
	Object.fromEntries(run.chains[0]?.nodes.map((n) => [n.node_id, n.status]) ?? []);

describe("读不到数据库过后顺延租约（#646）", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let api: ApiClient;
	let proxy: PgProxy | undefined;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		clock = new ManualClock();
		// 控制面连库经过转发（拿到真正的地址时才起转发）；测试自己的查询仍然用真正的地址。
		cp = await startTestControlPlane({
			clock,
			// 借不到连接时 100 毫秒就失败，不用等默认的 2 秒。
			engineWaits: { lockTimeoutMs: 2000, statementTimeoutMs: 10_000, borrowTimeoutMs: 100 },
			databaseUrl: async (url) => {
				proxy ??= await PgProxy.start(url);
				return proxy.urlFor(url);
			},
		});
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
		await proxy?.close();
		proxy = undefined;
	});

	const connect = async (name: string) => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name, slots: 4 });
		agents.push(agent);
		return agent;
	};

	/** 连接上 Agent、触发、派发出去（任务开始执行，租约从此刻起算）。 */
	const running = async () => {
		const agent = await connect("agent-a");
		const id = await api.orchestrationWith(chain([{ id: "a", retries: 1 }, { id: "b" }]));
		const runId = await api.triggerOk(id);
		await agent.nextAssign();
		return { agent, runId };
	};

	const attempts = async (runId: string) =>
		(await api.node(runId, "a")).attempts.map((t) => [t.attempt, t.status, t.error?.kind]);

	/** 第一次尝试被判丢（Agent 还连着，重试马上派发出去，第二次尝试是 queued 还是 dispatched 不定）。 */
	const judgedLost = (runId: string) =>
		eventually(async () => {
			const a = await api.node(runId, "a");
			expect(a.attempts.map((t) => [t.attempt, t.status, t.error?.kind])[0]).toEqual([
				1,
				"failed",
				"agent_lost",
			]);
			expect(a.attempts).toHaveLength(2);
		});

	it("断开 20 秒（跨过租约到期）：读得到之后按断开的那一段顺延一次，任务不被判丢；顺延之后照样按租约判丢", async () => {
		const { runId } = await running();

		// t=25 秒断开：租约（派发时的 t=0 + 30 秒）在这之后 5 秒到期。断连的这几轮扫描都读不到库。
		clock.advance(25 * SECOND);
		await proxy?.outage();
		await new Promise((r) => setTimeout(r, SWEEPS));
		// 断连期间时间照走：t=45 秒，租约早已到期，但判不了。
		clock.advance(20 * SECOND);
		await new Promise((r) => setTimeout(r, SWEEPS));

		// 恢复：第一次读到库的那一轮把已经到期的租约顺延断连的那一段（20 秒：30 → 50 秒）。没有顺延的话，
		// 恢复后的第一轮扫描就会按 t=45 > 30 把它判成 agent_lost。
		await proxy?.recover();
		await new Promise((r) => setTimeout(r, SWEEPS));
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);

		// 顺延只有一次、是有界的：Agent 之后再也没有心跳，推进到顺延后的到期时刻（t=51 > 50）照样判丢。
		clock.advance(6 * SECOND);
		await judgedLost(runId);
	});

	it("断开超过两个租约：恢复后最多顺延两个租约，已经过了上限的真失联任务照常判丢", async () => {
		const { runId } = await running();

		clock.advance(25 * SECOND);
		await proxy?.outage();
		await new Promise((r) => setTimeout(r, SWEEPS));
		// 断连 100 秒（超过两个租约）：t=125 秒。
		clock.advance(100 * SECOND);
		await new Promise((r) => setTimeout(r, SWEEPS));

		// 顺延封顶在两个租约（60 秒）：30 + 60 = 90 秒，已经过了——真失联的任务照常判丢，不会因为读不到太久就不用判。
		await proxy?.recover();
		await judgedLost(runId);
	});

	it("连续每轮都借不到连接（BorrowBusy 走的同一个判定）：恢复后同样按上限顺延，真死的 Agent 在上限之后仍被判丢", async () => {
		const { runId } = await running();

		// t=25 秒数据库卡住：连接能建立、一直不回话。之后每一轮扫描都借不到连接（BorrowTimeoutError），
		// 判不了到期。BorrowBusyError 是它的子类，走的是同一个 isBorrowTimeout 判定。
		clock.advance(25 * SECOND);
		proxy?.stall();
		// 每轮借连接 100 毫秒后失败，等它跑过好几轮。
		await new Promise((r) => setTimeout(r, 600));
		// 卡住 100 秒（超过两个租约）：t=125 秒。期间每轮都失败，读不到的那一段从 t=25 起算。
		clock.advance(100 * SECOND);
		await new Promise((r) => setTimeout(r, 600));

		// 恢复：顺延封顶在两个租约（30 + 60 = 90 秒 < 125），真死的 Agent 照常判丢。
		await proxy?.resume();
		await judgedLost(runId);
	});

	it("卡住 20 秒（跨过租约到期）：恢复后顺延断连的那一段，任务还在跑", async () => {
		const { agent, runId } = await running();

		clock.advance(25 * SECOND);
		proxy?.stall();
		await new Promise((r) => setTimeout(r, 600));
		clock.advance(20 * SECOND); // t=45
		await new Promise((r) => setTimeout(r, 600));

		await proxy?.resume();
		await new Promise((r) => setTimeout(r, SWEEPS));
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);

		// 恢复之后照常心跳，租约跟着续：任务继续跑，没被判丢。
		await agent.heartbeat();
		clock.advance(LEASE - SECOND);
		await agent.heartbeat();
		await new Promise((r) => setTimeout(r, SWEEPS));
		expect((await api.run(runId)).status).toBe("running");
		expect(statuses(await api.run(runId))).toMatchObject({ a: "running" });
	});
});
