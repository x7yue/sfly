// 一步里一个运行的链实例账本（engine/run-chains.ts）：只记状态和父子关系，计数按差调整，账本没建时的写入不用记，
// 提交之前核对库里的行。不连数据库：`tx` 用一个只会回放几行的替身；引擎里账本和库对得上，由 vitest 里开着的
// SFLY_VERIFY_RUN_CHAINS=1 在每个引擎的步提交之前核对（整套引擎测试都在核）。
import { describe, expect, it } from "vitest";
import {
	describeMismatch,
	type LedgerChain,
	RunChains,
	RunLedgers,
	VERIFY_RUN_CHAINS_ENV,
} from "../src/engine/run-chains.js";

const row = (id: string, over: Partial<LedgerChain> = {}): LedgerChain => ({
	id,
	chainId: id,
	parentChainInstanceId: null,
	status: "running",
	depth: 0,
	startedAt: new Date(0),
	stopTaskId: null,
	...over,
});

/** 回放固定几行的事务替身，记下它被读过没有（`select().from().where().orderBy()`）。 */
function fakeTx(rows: LedgerChain[]) {
	const calls = { reads: 0 };
	const tx = {
		select: () => ({
			from: () => ({
				where: () => ({
					orderBy: async () => {
						calls.reads++;
						return rows.map((r) => ({ ...r }));
					},
				}),
			}),
		}),
	};
	return { tx, calls };
}

/** 一步里账本用到的那部分：事务和提交之前的收尾。 */
function fakeStep(rows: LedgerChain[]) {
	const { tx, calls } = fakeTx(rows);
	const beforeCommit: Array<(last: unknown) => Promise<void>> = [];
	return {
		step: { tx, beforeCommit } as never as Parameters<RunLedgers["of"]>[0],
		beforeCommit,
		calls,
		/** 提交之前跑收尾；`rows` 是这时库里的链实例。 */
		commit: async (inDb: LedgerChain[]) => {
			for (const last of beforeCommit) await last({ tx: fakeTx(inDb).tx });
		},
	};
}

describe("RunChains：计数按状态的差调整", () => {
	it("同一个 ID 再 put 只记一份，状态变了计数跟着变", () => {
		const chains = new RunChains();
		chains.put(row("a"));
		chains.put(row("a"));
		expect([chains.size, chains.running, chains.failed]).toEqual([1, 1, 0]);
		chains.put(row("a", { status: "failed" }));
		expect([chains.size, chains.running, chains.failed]).toEqual([1, 0, 1]);
		chains.put(row("a", { status: "success" }));
		expect([chains.size, chains.running, chains.failed]).toEqual([1, 0, 0]);
		// 不假设上一个状态是运行中：直接从失败回到运行中（重试或停止期间先记为运行）也对。
		chains.put(row("b", { status: "failed" }));
		chains.put(row("b", { status: "running" }));
		expect([chains.size, chains.running, chains.failed]).toEqual([2, 1, 0]);
	});

	it("put 记的是自己的一份：之后改传进来的对象不影响账本", () => {
		const chains = new RunChains();
		const source = { ...row("a"), params: { secret: "x" } };
		chains.put(source);
		source.status = "failed";
		expect(chains.get("a")?.status).toBe("running");
		// 整行（带 params）传进来也只留账本要的那几列。
		expect(Object.keys(chains.get("a") ?? {}).sort()).toEqual(
			[
				"chainId",
				"depth",
				"id",
				"parentChainInstanceId",
				"startedAt",
				"status",
				"stopTaskId",
			].sort(),
		);
	});

	it("ancestry 从自己往上走到根；账本里没有它时是空的；父亲不在账本里就停在那里", () => {
		const chains = new RunChains();
		chains.put(row("root", { chainId: "entry" }));
		chains.put(row("mid", { chainId: "s1", parentChainInstanceId: "root", depth: 1 }));
		chains.put(row("leaf", { chainId: "s2", parentChainInstanceId: "mid", depth: 2 }));
		chains.put(row("orphan", { chainId: "s9", parentChainInstanceId: "gone", depth: 1 }));
		expect(chains.ancestry("leaf").map((c) => c.chainId)).toEqual(["s2", "s1", "entry"]);
		expect(chains.ancestry("root").map((c) => c.chainId)).toEqual(["entry"]);
		expect(chains.ancestry("orphan").map((c) => c.chainId)).toEqual(["s9"]);
		expect(chains.ancestry("nope")).toEqual([]);
	});
});

describe("RunLedgers：读库、不读库", () => {
	it("of 一步里同一个运行拿到的是同一份账本", async () => {
		const { step, calls } = fakeStep([row("a"), row("b", { status: "failed" })]);
		const ledgers = new RunLedgers();
		const first = await ledgers.of(step, "run-1");
		const second = await ledgers.of(step, "run-1");
		expect(second).toBe(first);
		expect(calls.reads).toBe(1);
		expect([first.size, first.running, first.failed]).toEqual([2, 1, 1]);
	});

	it("begin（新运行）不读库，账本从空开始", async () => {
		const { step, calls } = fakeStep([row("ignored")]);
		const ledgers = new RunLedgers();
		const chains = ledgers.begin(step, "run-1");
		chains.put(row("main"));
		expect((await ledgers.of(step, "run-1")).size).toBe(1);
		expect(calls.reads).toBe(0);
	});

	it("note：账本还没建时什么都不留，建账本的结果就是库里的行", async () => {
		// 库里（读的时候）已经含本步写的 child 的最新状态；建账本之前的 note 不影响结果。
		const { step, calls } = fakeStep([
			row("root"),
			row("child", { parentChainInstanceId: "root", status: "failed" }),
		]);
		const ledgers = new RunLedgers();
		ledgers.note("run-1", row("child", { parentChainInstanceId: "root" }));
		expect(calls.reads).toBe(0);
		const chains = await ledgers.of(step, "run-1");
		expect(calls.reads).toBe(1);
		expect([chains.size, chains.running, chains.failed]).toEqual([2, 1, 1]);
		expect(chains.get("child")?.status).toBe("failed");
	});

	it("note：账本已经建了就直接记；只 note 不用账本的步不读库", async () => {
		const { step, calls } = fakeStep([row("root")]);
		const ledgers = new RunLedgers();
		ledgers.note("run-1", row("c1"));
		ledgers.note("run-2", row("c2"));
		expect(calls.reads).toBe(0);
		const chains = await ledgers.of(step, "run-1");
		ledgers.note("run-1", row("c3"));
		expect(chains.get("c3")?.id).toBe("c3");
		// 别的运行的 note 不会混进来。
		expect(chains.get("c2")).toBeUndefined();
	});
});

describe("提交之前核对账本和库（SFLY_VERIFY_RUN_CHAINS）", () => {
	it("测试里开着这个开关", () => {
		expect(process.env[VERIFY_RUN_CHAINS_ENV]).toBe("1");
	});

	it("对得上就放行；库里多一行、状态不同、父亲不同、开始时间不同、计数不同都抛错", async () => {
		const rows = [row("a"), row("b", { parentChainInstanceId: "a", depth: 1 })];
		const ok = fakeStep(rows);
		await new RunLedgers().of(ok.step, "run-1");
		await expect(ok.commit(rows)).resolves.toBeUndefined();

		const cases: Array<[string, LedgerChain[]]> = [
			["多一行", [...rows, row("c")]],
			["少一行", [rows[0] as LedgerChain]],
			[
				"状态",
				[
					rows[0] as LedgerChain,
					row("b", { parentChainInstanceId: "a", depth: 1, status: "failed" }),
				],
			],
			["父亲", [rows[0] as LedgerChain, row("b", { parentChainInstanceId: null, depth: 1 })]],
			[
				"开始时间",
				[
					rows[0] as LedgerChain,
					row("b", { parentChainInstanceId: "a", depth: 1, startedAt: new Date(5) }),
				],
			],
			[
				"停止任务",
				[
					rows[0] as LedgerChain,
					row("b", { parentChainInstanceId: "a", depth: 1, stopTaskId: "t" }),
				],
			],
		];
		for (const [name, inDb] of cases) {
			const s = fakeStep(rows);
			await new RunLedgers().of(s.step, "run-1");
			await expect(s.commit(inDb), name).rejects.toThrow(/链实例账本和库对不上/);
		}
	});

	it("忘了把本步写的一行记进账本（绕过 put）：提交之前对不上，整步回滚", async () => {
		// 本步新写了 b，账本却是读库（还没有 b）之后没补：这正是「绕过账本」的错。
		const s = fakeStep([row("a")]);
		await new RunLedgers().of(s.step, "run-1");
		await expect(s.commit([row("a"), row("b")])).rejects.toThrow(/库里 2 行，账本 1 行/);
	});

	it("describeMismatch：计数和行逐项对；说清哪里不一样", () => {
		const chains = new RunChains();
		chains.put(row("a"));
		expect(describeMismatch([row("a")], chains)).toBeUndefined();
		expect(describeMismatch([row("a", { depth: 3 })], chains)).toMatch(/a 的 depth/);
		expect(describeMismatch([row("z")], chains)).toMatch(/账本里没有 z/);
	});
});
