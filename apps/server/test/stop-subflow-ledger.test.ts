// 停止子流程节点和链实例账本（engine/run-chains.ts）：停止写 `chain_instances.stop_task_id` 时，账本里这一行也要跟着记。
// 测试里每一步提交之前核对账本和库（SFLY_VERIFY_RUN_CHAINS）。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { RunLedgers, VERIFY_RUN_CHAINS_ENV } from "../src/engine/run-chains.js";
import { ApiClient } from "./support/api-client.js";
import { chainOf, echo, type Node, orchestration, spawn, statuses } from "./support/chains.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import type { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const stop = (id: string, subflow: string): Node => ({ id, kind: "stop_subflow", subflow });
const entry = (id = "entry"): Node => ({ id, kind: "entry", params: [] });
const subflowEntry = (id: string, name = id): Node => ({
	id,
	kind: "subflow_entry",
	name,
	params: [],
});

describe("停止子流程节点：链实例账本", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(
			cp.grpcUrl,
			{ name: "agent-a", slots: 24 },
			{ clock: cp.clock },
		);
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	/** 依次收下 n 个派发，按节点 ID 返回。 */
	async function assigns(n: number): Promise<Record<string, AssignedTask>> {
		const out: Record<string, AssignedTask> = {};
		for (let i = 0; i < n; i++) {
			const task = await agent.nextAssign();
			out[task.nodeId] = task;
		}
		return out;
	}

	it("上一个子流程结束的同一步里接着停止下一个子流程：先停的结束时账本已经建好，后停的那一行（停止任务）也记进账本，提交之前和库对得上", async () => {
		// 测试里每一步提交之前核对链实例账本和库（SFLY_VERIFY_RUN_CHAINS）：stop1 等 a 结束，a 的最后一个任务上报取消
		// 的那一步里 a 结束（读库建账本），stop1 成功，主链接着执行 stop2 停止 b；b 还有任务在 Agent 上，停止后仍是运行中，
		// 只有 stop_task_id 变了。账本不记这一行就和库对不上，整步回滚。
		const id = await api.orchestrationWith(
			orchestration(
				[
					[
						entry(),
						spawn("spawn-a"),
						spawn("spawn-b"),
						echo("load"),
						stop("stop1", "sub-a"),
						stop("stop2", "sub-b"),
						echo("cleanup"),
					],
					[subflowEntry("sub-a"), echo("watch-a")],
					[subflowEntry("sub-b"), echo("watch-b")],
				],
				[
					["spawn-a", "sub-a"],
					["spawn-b", "sub-b"],
				],
			),
		);
		const runId = await api.triggerOk(id);
		const first = await assigns(3);
		await agent.succeed(first.load as AssignedTask);
		expect((await agent.nextCancel()).taskId).toBe((first["watch-a"] as AssignedTask).taskId);
		await agent.cancelled(first["watch-a"] as AssignedTask);
		// 这一步 a 结束、stop1 成功、stop2 开始停止 b：向 b 的任务发取消。
		expect((await agent.nextCancel()).taskId).toBe((first["watch-b"] as AssignedTask).taskId);
		let run = await api.run(runId);
		expect(statuses(chainOf(run, "entry"))).toMatchObject({
			stop1: "success",
			stop2: "waiting",
			cleanup: "pending",
		});
		await agent.cancelled(first["watch-b"] as AssignedTask);
		const cleanup = await agent.nextAssign();
		expect(cleanup.nodeId).toBe("cleanup");
		await agent.succeed(cleanup);
		run = await api.run(runId);
		expect(run.status).toBe("success");
	});

	/** x 下面 p1、p2，p1 下面 c1，p2 下面 c2，另外 x 下面再带上 extra 指定的几个只有一个任务的子流程；每个子流程里有一个一直在运行的 tail 任务。 */
	const extras = (extra: number) => Array.from({ length: extra }, (_, i) => `e${i + 1}`);
	const nested = (extra = 0) =>
		orchestration(
			[
				[entry(), spawn("spawn"), echo("load"), stop("stop", "x"), echo("cleanup")],
				[
					subflowEntry("x"),
					spawn("sp1"),
					echo("gate0"),
					spawn("sp2"),
					...extras(extra).map((e) => spawn(`sp-${e}`)),
					echo("tail-x"),
				],
				[subflowEntry("p1"), echo("gate1"), spawn("sc1"), echo("tail-p1")],
				[subflowEntry("p2"), spawn("sc2"), echo("tail-p2")],
				[subflowEntry("c1"), echo("tail-c1")],
				[subflowEntry("c2"), echo("tail-c2")],
				...extras(extra).map((e) => [subflowEntry(e), echo(`tail-${e}`)]),
			],
			[
				["spawn", "x"],
				["sp1", "p1"],
				["sp2", "p2"],
				["sc1", "c1"],
				["sc2", "c2"],
				...extras(extra).map((e): [string, string] => [`sp-${e}`, e]),
			],
		);

	/** 到停止子流程节点开始执行之前：c2 在 c1 之前启动（它在更早的一步里），其余都在运行。 */
	async function untilStop(extra = 0): Promise<{
		runId: string;
		tasks: Record<string, AssignedTask>;
		tails: string[];
	}> {
		const clock = cp.clock as ManualClock;
		const runId = await api.triggerOk(await api.orchestrationWith(nested(extra)));
		const tasks = await assigns(3);
		expect(Object.keys(tasks).sort()).toEqual(["gate0", "gate1", "load"]);
		// p2、c2 和另外的子流程在这一步启动，开始时间比 c1 早。
		clock.advance(1000);
		await agent.succeed(tasks.gate0 as AssignedTask);
		Object.assign(tasks, await assigns(3 + extra));
		// c1 在更晚的一步启动。
		clock.advance(1000);
		await agent.succeed(tasks.gate1 as AssignedTask);
		Object.assign(tasks, await assigns(2));
		const tails = Object.keys(tasks).filter((n) => n.startsWith("tail-"));
		expect(tails).toHaveLength(5 + extra);
		return { runId, tasks, tails };
	}

	it("停止一个子流程和它的各级下级：先停它自己，再按「每个实例后面接它的直接子实例」的顺序停下级（x、p1、p2、c1、c2），后启动的 c1 排在 c2 之前", async () => {
		const { runId, tasks } = await untilStop();
		await agent.succeed(tasks.load as AssignedTask);
		const order = [];
		for (let i = 0; i < 5; i++) order.push((await agent.nextCancel()).taskId);
		const tail = (node: string) => (tasks[node] as AssignedTask).taskId;
		expect(order).toEqual(
			["tail-x", "tail-p1", "tail-p2", "tail-c1", "tail-c2"].map((n) => tail(n)),
		);
		for (const node of ["tail-x", "tail-p1", "tail-p2", "tail-c1", "tail-c2"]) {
			await agent.cancelled(tasks[node] as AssignedTask);
		}
		const cleanup = await agent.nextAssign();
		expect(cleanup.nodeId).toBe("cleanup");
		await agent.succeed(cleanup);
		const run = await api.run(runId);
		expect(run.status).toBe("success");
		expect(statuses(chainOf(run, "entry"))).toMatchObject({ stop: "success", cleanup: "success" });
	});

	it.each([
		{ label: "只有各级下级", extra: 0 },
		{ label: "下级之外还有别的子流程", extra: 6 },
	])("停止一个子流程和它的各级下级（$label）：从停止开始到最后一个子流程结束，读链实例表只在建账本时发生", async ({
		extra,
	}) => {
		// 提交之前的核对自己也要读库，这里关掉，只数引擎自己发的语句。
		const verify = process.env[VERIFY_RUN_CHAINS_ENV];
		delete process.env[VERIFY_RUN_CHAINS_ENV];
		const recorded: string[] = [];
		const original = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
		let spy: { mockRestore(): void } | undefined;
		let steps = 0;
		try {
			const { tasks, tails } = await untilStop(extra);
			// 停止那一步，加每个子流程里的任务取消之后结束的各一步。
			steps = 1 + tails.length;
			spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
				this: pg.Client,
				...args: unknown[]
			) {
				const first = args[0];
				const text = typeof first === "string" ? first : ((first as { text?: string }).text ?? "");
				recorded.push(text);
				return original.apply(this, args);
			} as never);
			await agent.succeed(tasks.load as AssignedTask);
			for (let i = 0; i < tails.length; i++) await agent.nextCancel();
			for (const node of tails) await agent.cancelled(tasks[node] as AssignedTask);
			expect((await agent.nextAssign()).nodeId).toBe("cleanup");
		} finally {
			spy?.mockRestore();
			if (verify !== undefined) process.env[VERIFY_RUN_CHAINS_ENV] = verify;
		}
		// 读链实例表的语句：从它读的，不含读运行时附带的那一小段。
		const reads = recorded.filter(
			(t) =>
				/^\s*select\b/i.test(t) &&
				!/^\s*select "runs"\./i.test(t) &&
				/from "chain_instances"/.test(t),
		);
		// 读链实例表的语句只来自建账本。
		expect(reads.length).toBeLessThanOrEqual(steps);
	});
	it("账本从库里读一个运行的链实例：读出来的先后不影响结果，同一个父实例下开始时间相同的兄弟按 (开始时间, ID) 升序（ID 从大到小插入）", async () => {
		const runId = await api.triggerOk(
			await api.orchestrationWith(orchestration([[entry(), echo("only")]], [])),
		);
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		const database = openDatabase(cp.database.url, () => {});
		try {
			const { rows } = await client.query<{ id: string }>(
				"select id from chain_instances where run_id = $1 and parent_chain_instance_id is null",
				[runId],
			);
			const main = (rows[0] as { id: string }).id;
			const siblings = [
				"ffffffff-0000-4000-8000-000000000003",
				"ffffffff-0000-4000-8000-000000000002",
				"ffffffff-0000-4000-8000-000000000001",
			];
			for (const [i, id] of siblings.entries()) {
				await client.query(
					`insert into chain_instances (id, run_id, chain_id, parent_chain_instance_id, depth, params, status, started_at)
					values ($1, $2, $3, $4, 1, '{}', 'running', '2026-01-01T00:00:00Z')`,
					[id, runId, `sib${i}`, main],
				);
			}
			const ledger = await new RunLedgers().of(
				{ tx: database.db, beforeCommit: [] } as never,
				runId,
			);
			expect(ledger.childrenOf(main).map((c) => c.id)).toEqual([...siblings].reverse());
			expect(ledger.subtree(main).map((c) => c.id)).toEqual([main, ...[...siblings].reverse()]);
			expect(ledger.runningIn(main)).toBe(4);
		} finally {
			await client.end();
			await database.close();
		}
	});
});
