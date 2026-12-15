// 读不到数据库的那一段过后顺延租约（#646 第 3 条）：断连期间判不了到期，恢复后不能按断连前的时刻清算——
// 那会把断连期间到期的租约整批判成失联。
// 「数据库整体不可用一小段时间再恢复」用 PgProxy：outage() 掐断所有连接、不再接受新的（数据库重启时的样子），
// recover() 在同一个端口上重新监听；stall() 掐断现有连接、新连接只接受不转发（数据库卡住：借不到连接、每轮扫描都以
// BorrowTimeoutError 失败）。时间只由手动时钟推进；扫描每 20 毫秒跑一次（test-control-plane.ts 的 sweepIntervalMs）。
//
// 「读不到的那一段」从最后一次读到库起算（#1320：`dispatch-protocol.ts` 里的 `#reachableAt`），所以断开之前先跑一轮
// 读得到的扫描（`cleanRound()`）把起点推到当前时刻——手动时钟在推进之前一直是 t=0，启动阶段偶发的借连接超时会让起点
// 停在 t=0，不往前推的话顺延量会把数据库还好的那 25 秒也算进去。恢复之后哪一轮第一次读得到不定（连接池里还有断开的
// 连接），不按固定时长等，而是等租约在库里真的被往后推了。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBorrowTimeout } from "../src/db/engine-waits.js";
import { ApiClient, type RunView } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { PgProxy } from "./support/pg-proxy.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECOND = 1000;
/** 控制面默认的任务租约：30 秒。 */
const LEASE = 30 * SECOND;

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
		// 用例中途失败时转发可能还卡着：先放开，`cp.close()` 断开连接才不会等到钩子超时。
		await proxy?.resume();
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

	/** 自己跑一轮周期扫描。 */
	const sweep = () => cp.current.engine.expireTasks();

	/** 跑一轮扫描、要求这一轮读不到库：「读不到的那一段」从此刻（手动时钟）起算。 */
	const unreadable = async () => {
		await expect(sweep()).rejects.toThrow();
	};

	/**
	 * 读得到的时候先跑一轮，把之前记下的「读不到」清掉（恢复后的第一轮无论如何都会清）。手动时钟在推进之前一直是 t=0，
	 * 启动阶段偶发的借连接超时（借连接的上限在这里只有 100 毫秒）也会把「最后一次读到库」留在 t=0：不清掉的话，
	 * 顺延量会从 t=0 算起，把数据库还好的那 25 秒也算进去。
	 */
	const cleanRound = async () => {
		await expect(sweep()).resolves.toBeTypeOf("number");
	};

	/** 这次运行里节点 a 第 `attempt` 次尝试的租约到期时刻（毫秒）。直接读库：断连、卡住时也读得到。 */
	const leaseOf = async (runId: string, attempt: number) => {
		const [row] = await queryRows<{ lease_expires_at: Date | null }>(
			cp.database.url,
			"select lease_expires_at from tasks where run_id = $1 and node_id = 'a' and attempt = $2",
			[runId, attempt],
		);
		const at = row?.lease_expires_at?.getTime();
		expect(at).toBeTypeOf("number");
		return at as number;
	};

	/**
	 * 等到某一轮扫描真的读到库、把租约往后推了 `by` 毫秒为止。恢复之后连接池里还有断开的连接，哪一轮第一次读得到不定：
	 * 不等它落下去就推进时钟，顺延量会按推过之后的时刻算，之后的断言都不成立。
	 */
	const shifted = (runId: string, before: number, by: number) =>
		eventually(async () => expect(await leaseOf(runId, 1)).toBe(before + by), 10_000);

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
		}, 10_000);

	it("断开 20 秒（跨过租约到期）：读得到之后按断开的那一段顺延一次，任务不被判丢；顺延之后照样按租约判丢", async () => {
		const { runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		// t=25 秒断开：租约（派发时的 t=0 + 30 秒）在这之后 5 秒到期。断开之后跑一轮扫描，从这一刻起读不到。
		clock.advance(25 * SECOND);
		await cleanRound();
		await proxy?.outage();
		await unreadable();
		// 断连期间时间照走：t=45 秒，租约早已到期，但判不了。
		clock.advance(20 * SECOND);

		// 恢复：第一次读到库的那一轮把已经到期的租约顺延断连的那一段（20 秒：30 → 50 秒）。没有顺延的话，
		// 恢复后的第一轮扫描就会按 t=45 > 30 把它判成 agent_lost。
		await proxy?.recover();
		await shifted(runId, leasedFor, 20 * SECOND);
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);

		// 顺延只有一次、是有界的：Agent 之后再也没有心跳，推进到顺延后的到期时刻（t=51 > 50）照样判丢。
		clock.advance(6 * SECOND);
		await judgedLost(runId);
	});

	it("断开超过两个租约：恢复后最多顺延两个租约，已经过了上限的真失联任务照常判丢", async () => {
		const { runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		clock.advance(25 * SECOND);
		await cleanRound();
		await proxy?.outage();
		await unreadable();
		// 断连 100 秒（超过两个租约）：t=125 秒。
		clock.advance(100 * SECOND);

		// 顺延封顶在两个租约（60 秒）：30 + 60 = 90 秒，已经过了——真失联的任务照常判丢，不会因为读不到太久就不用判。
		await proxy?.recover();
		await judgedLost(runId);
		// 判丢之前确实按上限顺延了，不是压根没顺延：断连的那一段有 100 秒，只顺延了两个租约。
		expect(await leaseOf(runId, 1)).toBe(leasedFor + 2 * LEASE);
	});

	it("连续每轮都借不到连接（BorrowBusy 走的同一个判定）：恢复后同样按上限顺延，真死的 Agent 在上限之后仍被判丢", async () => {
		const { runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		// t=25 秒数据库卡住：连接能建立、一直不回话。之后每一轮扫描都借不到连接（BorrowTimeoutError），
		// 判不了到期。BorrowBusyError 是它的子类，走的是同一个 isBorrowTimeout 判定。
		clock.advance(25 * SECOND);
		await cleanRound();
		proxy?.stall();
		// 这一轮借连接 100 毫秒后失败，从这一刻起读不到。
		await unreadable();
		// 卡住 100 秒（超过两个租约）：t=125 秒。期间每轮都失败。
		clock.advance(100 * SECOND);

		// 恢复：顺延封顶在两个租约（30 + 60 = 90 秒 < 125），真死的 Agent 照常判丢；不会按卡住的那 100 秒无限延长。
		await proxy?.resume();
		await judgedLost(runId);
		expect(await leaseOf(runId, 1)).toBe(leasedFor + 2 * LEASE);
	});

	it("卡住 20 秒（跨过租约到期）：恢复后顺延断连的那一段，任务还在跑", async () => {
		const { agent, runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		clock.advance(25 * SECOND);
		await cleanRound();
		proxy?.stall();
		await unreadable();
		clock.advance(20 * SECOND); // t=45

		await proxy?.resume();
		// 顺延断连的那 20 秒（30 → 50 秒）落下去之后再看：这一轮照样判不了到期，任务还是 running。
		await shifted(runId, leasedFor, 20 * SECOND);
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);

		// 恢复之后照常心跳，租约跟着续：任务继续跑，没被判丢。
		await agent.heartbeat();
		clock.advance(LEASE - SECOND);
		await agent.heartbeat();
		expect((await api.run(runId)).status).toBe("running");
		expect(statuses(await api.run(runId))).toMatchObject({ a: "running" });
	});

	it("借不到连接只算断连、不推迟下一轮：下一轮照常读库，恢复后马上按断连的那一段顺延（#1332）", async () => {
		const { runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		// t=25 秒数据库卡住：「读不到的那一段」从这一刻起算（上一轮读得到）。
		clock.advance(25 * SECOND);
		await cleanRound();
		// 先推进时钟、再让这一轮借不到连接：失败发生在 t=45 秒。旧实现把「繁忙」也记成借不到连接，会在这里把下一轮
		// 推迟到 47 秒；之后时钟不再推进，推迟就永远不解除。
		proxy?.stall();
		clock.advance(20 * SECOND);
		// 掐断连接后头一轮可能先以连接错误结束（那条连接是在查询中途被掐断的）；再往后就是借不到连接（池里的连接
		// 都断了，新连接只被接受、握不上手：BorrowTimeoutError）。这次注入要的正是这一种。
		let borrowedOut = false;
		for (let round = 0; round < 10 && !borrowedOut; round++) {
			const failure = await sweep().then(
				() => undefined,
				(error: unknown) => error,
			);
			borrowedOut = isBorrowTimeout(failure);
		}
		expect(borrowedOut).toBe(true);

		// 借不到连接只算断连，不算繁忙：下一轮不推迟，照样去读库（读不到，仍以借不到连接失败）。推迟了的话这一轮
		// 在 t=45 秒直接返回 0——库还卡着，返回 0 就说明它压根没读。
		await expect(sweep()).rejects.toThrow();

		await proxy?.resume();
		// 没有新的时钟推进：下一轮直接按 25..45 这 20 秒顺延（30 → 50 秒），任务不被判丢。
		await shifted(runId, leasedFor, 20 * SECOND);
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
	});

	it("过时的一轮（时钟推进之前开始、推进之后才失败）不能把断连的起点算早（#1320）", async () => {
		const { runId } = await running();
		const leasedFor = await leaseOf(runId, 1);

		// 扣住周期扫描下一轮发出的那条查询：这一轮停在 t=0（手动时钟还没推进），好一阵之后才失败。
		// CI 上偶发失败走的就是这条路：一轮在时钟推进之前开始、推进之后才以连接错误结束。
		proxy?.hold(/select "id" from "tasks"/);
		await eventually(async () => expect(proxy?.heldCount).toBe(1), 10_000);

		// t=25 秒：库读得到，先跑一轮，把「最后一次读到库」推到 25 秒（旧实现把断连的起点记在这一轮失败时
		// 抓的 now 上，也就是 t=0）。
		clock.advance(25 * SECOND);
		await cleanRound();
		// 从这一刻起卡住：卡在 t=0 的那一轮这时才以连接错误结束。
		proxy?.stall();
		clock.advance(20 * SECOND); // t=45

		await proxy?.resume();
		// 真正断连的是 25..45 这 20 秒：顺延 20 秒（30 → 50 秒），不能按那一轮开始时的 t=0 算成 45 秒。
		await shifted(runId, leasedFor, 20 * SECOND);
		expect(await attempts(runId)).toEqual([[1, "running", undefined]]);
	});
});
