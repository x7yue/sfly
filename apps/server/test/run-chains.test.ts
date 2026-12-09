// 一步里一个运行的链实例账本（engine/run-chains.ts）：只记状态和父子关系，计数按差调整，账本没建时的写入不用记，
// 提交之前核对库里的行。不连数据库：`tx` 用一个只会回放几行的替身；引擎里账本和库对得上，由 vitest 里开着的
// SFLY_VERIFY_RUN_CHAINS=1 在每个引擎的步提交之前核对（整套引擎测试都在核）。
import { describe, expect, it, vi } from "vitest";
import {
	describeMismatch,
	type LedgerChain,
	RunChains,
	RunLedgers,
	VERIFY_RUN_CHAINS_ENV,
} from "../src/engine/run-chains.js";
import type { RunRow } from "../src/engine/step.js";
import { stopResult } from "../src/engine/stop-subflow.js";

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

/** 回放固定几行的事务替身，记下它被读过没有（`select().from().where()`，核对时还带 `orderBy`）。 */
function fakeTx(rows: LedgerChain[]) {
	const calls = { reads: 0 };
	const read = async () => {
		calls.reads++;
		return rows.map((r) => ({ ...r }));
	};
	const tx = {
		select: () => ({
			from: () => ({
				where: () => ({
					// 账本读库不排序，直接等 where 的结果；提交之前的核对才带 orderBy。
					// biome-ignore lint/suspicious/noThenProperty: 替身要像查询构造器一样可以直接 await
					then: (resolve: (v: LedgerChain[]) => void, reject: (e: unknown) => void) =>
						read().then(resolve, reject),
					orderBy: read,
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

// ---- 父子关系：子实例的先后、各级下级里运行中的个数、入口 ID 取哪个实例、子树展开 ----

const at = (ms: number) => new Date(ms);
/** 一个子实例：入口 ID 取 ID，开始时间 `ms`。 */
const kid = (id: string, parent: string | null, ms: number, over: Partial<LedgerChain> = {}) =>
	row(id, {
		parentChainInstanceId: parent,
		depth: parent === null ? 0 : 1,
		startedAt: at(ms),
		...over,
	});
const ids = (list: LedgerChain[]) => list.map((c) => c.id);

/** 原写法：库里按 `depth, started_at, id` 排好的行，从 root 起每个队首后面接上它的直接子实例。 */
function originalSubtree(chains: LedgerChain[], root: LedgerChain): LedgerChain[] {
	const sorted = [...chains].sort(
		(a, b) =>
			a.depth - b.depth ||
			a.startedAt.getTime() - b.startedAt.getTime() ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	const out = [root];
	for (let i = 0; i < out.length; i++) {
		const parent = out[i];
		out.push(...sorted.filter((c) => c.parentChainInstanceId === parent?.id));
	}
	return out;
}

/** 固定种子的随机数（每次跑出同样的森林）。 */
function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("RunChains：子实例按 (开始时间, ID) 排", () => {
	it("同一个开始时间的兄弟按 ID 升序，和记下的先后（ID 倒着记）无关", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		for (const id of ["f", "e", "d", "c"]) chains.put(kid(id, "root", 100));
		expect(ids(chains.childrenOf("root"))).toEqual(["c", "d", "e", "f"]);
		expect(ids(chains.subtree("root"))).toEqual(["root", "c", "d", "e", "f"]);
	});

	it("开始时间不同的兄弟按开始时间排，和记下的先后（后开始的先记）无关", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		chains.put(kid("late", "root", 300));
		chains.put(kid("early", "root", 100));
		chains.put(kid("mid", "root", 200));
		chains.put(kid("tie-b", "root", 200));
		expect(ids(chains.childrenOf("root"))).toEqual(["early", "mid", "tie-b", "late"]);
	});

	it("同一个父实例的兄弟在不同的步里记下：先开始的在前", () => {
		const chains = new RunChains();
		chains.put(kid("x", null, 0));
		chains.put(kid("p1", "x", 100));
		chains.put(kid("p3", "x", 300));
		expect(ids(chains.childrenOf("x"))).toEqual(["p1", "p3"]);
	});

	it("没有子实例、账本里没有的实例：空", () => {
		const chains = new RunChains();
		chains.put(kid("leaf", null, 0));
		expect(chains.childrenOf("leaf")).toEqual([]);
		expect(chains.childrenOf("nope")).toEqual([]);
		expect(chains.subtree("nope")).toEqual([]);
	});

	it("同一个实例再 put 不会让它在兄弟里重复出现", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		chains.put(kid("a", "root", 100));
		chains.put(kid("a", "root", 100, { status: "failed" }));
		chains.put(kid("b", "root", 100));
		expect(ids(chains.childrenOf("root"))).toEqual(["a", "b"]);
	});
});

describe("RunChains：子树展开", () => {
	/** x 下面 p1、p2，p1 下面 c1，p2 下面 c2；c2 比 c1 早开始（p2 的子实例在更早的一步里启动）。 */
	const build = (order: string[]) => {
		const all: Record<string, LedgerChain> = {
			x: kid("x", null, 0),
			p1: kid("p1", "x", 10, { depth: 1 }),
			p2: kid("p2", "x", 20, { depth: 1 }),
			c1: kid("c1", "p1", 50, { depth: 2 }),
			c2: kid("c2", "p2", 30, { depth: 2 }),
		};
		const chains = new RunChains();
		for (const id of order) chains.put(all[id] as LedgerChain);
		return chains;
	};

	it("每个队首的子实例接到队尾：x, p1, p2, c1, c2（c2 开始得更早也排在 c1 之后）", () => {
		for (const order of [
			["x", "p1", "p2", "c2", "c1"],
			["x", "p1", "p2", "c1", "c2"],
			["c2", "c1", "p2", "p1", "x"],
		]) {
			expect(ids(build(order).subtree("x")), order.join()).toEqual(["x", "p1", "p2", "c1", "c2"]);
		}
	});

	it("从中间的实例起只展开它自己的下级", () => {
		const chains = build(["x", "p1", "p2", "c1", "c2"]);
		expect(ids(chains.subtree("p2"))).toEqual(["p2", "c2"]);
		expect(ids(chains.subtree("c1"))).toEqual(["c1"]);
	});

	it("和原写法（库里按 depth, started_at, id 排好的行逐层过滤）在随机的森林上逐个比：顺序、各级下级里运行中的个数、入口 ID 取哪个实例", () => {
		const statuses: LedgerChain["status"][] = ["running", "success", "failed", "cancelled"];
		for (let seed = 1; seed <= 300; seed++) {
			const next = rng(seed);
			const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
			const n = 2 + Math.floor(next() * 30);
			const rows: LedgerChain[] = [];
			for (let i = 0; i < n; i++) {
				const parent = i === 0 || next() < 0.15 ? undefined : pick(rows);
				rows.push(
					row(
						`${Math.floor(next() * 0xffffff)
							.toString(16)
							.padStart(6, "0")}-${i}`,
						{
							chainId: pick(["s1", "s2", "s3", "s4"]),
							parentChainInstanceId: parent?.id ?? null,
							depth: parent ? parent.depth + 1 : 0,
							// 开始时间只有几种取值：同一个开始时间下有好几个兄弟。
							startedAt: at(1000 * Math.floor(next() * 4)),
							status: pick(statuses),
						},
					),
				);
			}
			// 记下的先后随机（下级可以比上级先记），一部分实例随后换状态再记一遍。
			const chains = new RunChains();
			const order = [...rows].sort(() => next() - 0.5);
			for (const r of order) chains.put(r);
			for (const r of rows) {
				if (next() < 0.4) {
					r.status = pick(statuses);
					chains.put(r);
				}
			}
			const named = [...rows].sort(
				(a, b) =>
					a.depth - b.depth ||
					a.startedAt.getTime() - b.startedAt.getTime() ||
					(a.id < b.id ? -1 : 1),
			);
			for (const r of rows) {
				const expected = originalSubtree(rows, r);
				const label = `seed ${seed} ${r.id}`;
				expect(ids(chains.subtree(r.id)), label).toEqual(ids(expected));
				expect(chains.runningIn(r.id), label).toBe(
					expected.filter((c) => c.status === "running").length,
				);
			}
			for (const chainId of ["s1", "s2", "s3", "s4"]) {
				expect(chains.byChainId(chainId)?.id, `seed ${seed} ${chainId}`).toBe(
					named.find((c) => c.chainId === chainId)?.id,
				);
			}
		}
	});
});

describe("RunChains：各级下级里运行中的个数", () => {
	it("本身和下级里运行中的都算，状态变了沿父链跟着变", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		chains.put(kid("mid", "root", 10, { depth: 1 }));
		chains.put(kid("leaf", "mid", 20, { depth: 2, chainId: "deep" }));
		expect([chains.runningIn("root"), chains.runningIn("mid"), chains.runningIn("leaf")]).toEqual([
			3, 2, 1,
		]);
		chains.put(kid("leaf", "mid", 20, { depth: 2, chainId: "deep", status: "success" }));
		expect([chains.runningIn("root"), chains.runningIn("mid"), chains.runningIn("leaf")]).toEqual([
			2, 1, 0,
		]);
		chains.put(kid("mid", "root", 10, { depth: 1, status: "failed" }));
		expect([chains.runningIn("root"), chains.runningIn("mid")]).toEqual([1, 0]);
		// 回到运行中（停止期间先记为运行）。
		chains.put(kid("mid", "root", 10, { depth: 1 }));
		expect([chains.runningIn("root"), chains.runningIn("mid")]).toEqual([2, 1]);
		chains.put(kid("root", null, 0, { status: "success" }));
		expect(chains.runningIn("root")).toBe(1);
	});

	it("下级比上级先记下：上级记下时它们的个数一起算进来，再往上的上级也加上", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		// mid 还不在账本里：leaf 先记。
		chains.put(kid("leaf", "mid", 20, { depth: 2, chainId: "deep" }));
		chains.put(kid("leaf2", "mid", 25, { depth: 2, chainId: "deep2", status: "success" }));
		expect(chains.runningIn("root")).toBe(1);
		chains.put(kid("mid", "root", 10, { depth: 1 }));
		expect([chains.runningIn("mid"), chains.runningIn("root")]).toEqual([2, 3]);
		// 之后 leaf 结束，mid 和 root 都跟着减。
		chains.put(kid("leaf", "mid", 20, { depth: 2, chainId: "deep", status: "success" }));
		expect([chains.runningIn("mid"), chains.runningIn("root")]).toEqual([1, 2]);
	});

	it("账本里没有的实例：0", () => {
		expect(new RunChains().runningIn("nope")).toBe(0);
	});

	it("同一个实例原样再 put：个数不变", () => {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		chains.put(kid("a", "root", 10, { depth: 1 }));
		for (let i = 0; i < 3; i++) chains.put(kid("a", "root", 10, { depth: 1 }));
		expect([chains.runningIn("root"), chains.runningIn("a")]).toEqual([2, 1]);
	});
});

describe("RunChains：同一个入口 ID 有几个实例时取最靠前的", () => {
	it("按 (深度, 开始时间, ID)：和记下的先后无关", () => {
		for (const order of [
			["deep", "early", "late"],
			["late", "early", "deep"],
		]) {
			const all: Record<string, LedgerChain> = {
				deep: kid("deep", "other", 5, { chainId: "s", depth: 2 }),
				early: kid("early", null, 10, { chainId: "s", depth: 1 }),
				late: kid("late", null, 20, { chainId: "s", depth: 1 }),
			};
			const chains = new RunChains();
			for (const id of order) chains.put(all[id] as LedgerChain);
			expect(chains.byChainId("s")?.id, order.join()).toBe("early");
		}
		const same = new RunChains();
		for (const id of ["c", "a", "b"]) same.put(kid(id, null, 10, { chainId: "s", depth: 1 }));
		expect(same.byChainId("s")?.id).toBe("a");
		expect(same.byChainId("missing")).toBeUndefined();
	});
});

describe("只访问用到的实例", () => {
	/** 一棵子树（目标 t0 和它的下级）和旁边别的分支。 */
	function forest() {
		const chains = new RunChains();
		chains.put(kid("root", null, 0));
		for (let i = 0; i < 40; i++) chains.put(kid(`other${i}`, "root", 1 + i, { depth: 1 }));
		chains.put(kid("t0", "root", 100, { depth: 1, chainId: "target" }));
		chains.put(kid("t1", "t0", 101, { depth: 2 }));
		chains.put(kid("t2", "t0", 102, { depth: 2 }));
		for (let i = 0; i < 40; i++) chains.put(kid(`far${i}`, "other3", 200 + i, { depth: 2 }));
		return chains;
	}

	it("subtree：只取子树里各实例的子实例，别的分支不碰", () => {
		const chains = forest();
		const spy = vi.spyOn(chains, "childrenOf");
		expect(ids(chains.subtree("t0"))).toEqual(["t0", "t1", "t2"]);
		expect(spy).toHaveBeenCalledTimes(3);
	});

	it("停止结果：直接读个数，不展开子树，也不看别的实例", () => {
		const chains = forest();
		const children = vi.spyOn(chains, "childrenOf");
		const subtree = vi.spyOn(chains, "subtree");
		const run = { id: "run-1" } as never as RunRow;
		expect(stopResult(chains, run, "target")).toBeUndefined();
		for (const id of ["t0", "t1", "t2"]) {
			chains.put({ ...(chains.get(id) as LedgerChain), status: "success" });
		}
		// t0 记成 success 之后下级也都是 success：结果是 t0 自己的状态。
		expect(stopResult(chains, run, "target")).toBe("success");
		expect(children).not.toHaveBeenCalled();
		expect(subtree).not.toHaveBeenCalled();
		expect(() => stopResult(chains, run, "nope")).toThrow(/no instance/);
		expect(() => stopResult(chains, run, undefined)).toThrow(/no instance/);
	});
});

describe("提交之前核对：父子关系", () => {
	it("子实例的先后和库里排序不同、入口 ID 取的实例不同，都对不上", () => {
		const rows = [
			kid("root", null, 0),
			kid("a", "root", 10, { depth: 1 }),
			kid("b", "root", 10, { depth: 1 }),
			kid("c", "root", 10, { depth: 1 }),
		];
		const chains = new RunChains();
		for (const r of rows) chains.put(r);
		expect(describeMismatch(rows, chains)).toBeUndefined();
		// 库里的行没按 ID 排（比如读库时漏了排序）：兄弟的先后和账本不一样。
		const shuffled = [rows[0], rows[3], rows[2], rows[1]] as LedgerChain[];
		expect(describeMismatch(shuffled, chains)).toMatch(/root 的子实例/);
	});
});
