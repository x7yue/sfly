import { asc, eq } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { type ChainStatus, chainInstances } from "../db/schema.js";
import type { Step } from "./step.js";

/**
 * 设成 `1` 时，每一步提交之前把账本和库里的链实例逐行比对，对不上就抛错（整个事务回滚）。
 * 只给测试开（vitest.config.ts），生产不设。
 */
export const VERIFY_RUN_CHAINS_ENV = "SFLY_VERIFY_RUN_CHAINS";

/** 账本里一个链实例记的东西：状态和父子关系，不含 `params`。 */
export interface LedgerChain {
	id: string;
	chainId: string;
	parentChainInstanceId: string | null;
	status: ChainStatus;
	depth: number;
	startedAt: Date;
	stopTaskId: string | null;
}

/** 库里一行链实例里账本要记的那几列（`.returning()` 的整行也满足）。 */
export type LedgerSource = LedgerChain;

const ledgerColumns = {
	id: chainInstances.id,
	chainId: chainInstances.chainId,
	parentChainInstanceId: chainInstances.parentChainInstanceId,
	status: chainInstances.status,
	depth: chainInstances.depth,
	startedAt: chainInstances.startedAt,
	stopTaskId: chainInstances.stopTaskId,
};

const keep = (row: LedgerSource): LedgerChain => ({
	id: row.id,
	chainId: row.chainId,
	parentChainInstanceId: row.parentChainInstanceId,
	status: row.status,
	depth: row.depth,
	startedAt: row.startedAt,
	stopTaskId: row.stopTaskId,
});

/** 兄弟之间的先后：开始时间，相同的按 ID（和库里 `ORDER BY started_at, id` 一样；UUID 是小写十六进制，按字符串比和按字节比同序）。 */
const siblingOrder = (a: LedgerChain, b: LedgerChain): number =>
	a.startedAt.getTime() - b.startedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 同一个运行里的先后：深度、开始时间、ID（和库里 `ORDER BY depth, started_at, id` 一样）。 */
const runOrder = (a: LedgerChain, b: LedgerChain): number =>
	a.depth - b.depth || siblingOrder(a, b);

/**
 * 一个运行的链实例账本：只活在一个步里，步结束就丢。
 *
 * 账本 = 这个运行在库里的链实例（状态、父子关系）。本步里写 `chain_instances` 的只有四处（新建主链、启动子流程实例、停止、链结束），
 * 都经 {@link RunChains.put}，用库里 `returning` 回来的行更新自己，所以账本和库不会各说各话。
 * `put` 对同一个 ID 可以重复调用（后一次覆盖前一次、计数按差调整）。账本是在本步的写入之后才第一次读库建起来时，
 * 读到的已经是写入之后的最新状态，那些写入不用再记。
 *
 * 父子关系：每个链实例有一个按 `(started_at, id)` 排好的子实例列表，每个链实例记着它自己和下级里状态是运行中的个数
 * （记下新实例、状态变化时沿父链调整）。
 */
export class RunChains {
	readonly #rows = new Map<string, LedgerChain>();
	/** 父实例 ID → 子实例 ID，按 `(started_at, id)` 升序；父实例不一定已经记下。 */
	readonly #children = new Map<string, string[]>();
	/** 实例 ID → 它自己和各级下级里状态是运行中的个数。 */
	readonly #runningIn = new Map<string, number>();
	/** 子流程入口 ID → 这个入口的实例（有几个时取 `(depth, started_at, id)` 最靠前的）。 */
	readonly #byChainId = new Map<string, string>();
	#running = 0;
	#failed = 0;

	/** 状态是运行中的链实例数。 */
	get running(): number {
		return this.#running;
	}

	/** 状态是失败的链实例数。 */
	get failed(): number {
		return this.#failed;
	}

	get size(): number {
		return this.#rows.size;
	}

	get(id: string): LedgerChain | undefined {
		return this.#rows.get(id);
	}

	[Symbol.iterator](): Iterator<LedgerChain> {
		return this.#rows.values();
	}

	/** 记下（或更新）一个链实例；计数按「上一个状态 → 新状态」调整，不假设上一个状态是运行中。 */
	put(source: LedgerSource): void {
		const row = keep(source);
		const prev = this.#rows.get(row.id);
		if (prev) this.#count(prev.status, -1);
		this.#count(row.status, 1);
		this.#rows.set(row.id, row);
		const own = row.status === "running" ? 1 : 0;
		if (prev) {
			const was = prev.status === "running" ? 1 : 0;
			if (was !== own) this.#adjust(row.id, own - was);
			return;
		}
		this.#link(row, own);
	}

	/** 第一次记下一个实例：挂到父实例的子实例列表里，登记它的入口 ID，算它的运行中个数并加到各级上级上。 */
	#link(row: LedgerChain, own: number): void {
		if (row.parentChainInstanceId !== null) {
			const list = this.#children.get(row.parentChainInstanceId) ?? [];
			let at = list.length;
			while (at > 0 && siblingOrder(this.#rows.get(list[at - 1] as string) as LedgerChain, row) > 0)
				at--;
			list.splice(at, 0, row.id);
			this.#children.set(row.parentChainInstanceId, list);
		}
		const first = this.#rows.get(this.#byChainId.get(row.chainId) ?? "");
		if (!first || runOrder(row, first) < 0) this.#byChainId.set(row.chainId, row.id);
		// 下级可能比它先记下（父实例还没进账本时先记下的）：它们的个数这时才算进来。
		let total = own;
		for (const child of this.#children.get(row.id) ?? []) total += this.#runningIn.get(child) ?? 0;
		this.#runningIn.set(row.id, total);
		if (total !== 0 && row.parentChainInstanceId !== null)
			this.#adjust(row.parentChainInstanceId, total);
	}

	/** 实例和它的各级上级的运行中个数加 `delta`（走到账本里没有的上级为止）。 */
	#adjust(id: string, delta: number): void {
		for (let at: string | null = id; at !== null; ) {
			this.#runningIn.set(at, (this.#runningIn.get(at) ?? 0) + delta);
			at = this.#rows.get(at)?.parentChainInstanceId ?? null;
		}
	}

	#count(status: ChainStatus, delta: number): void {
		if (status === "running") this.#running += delta;
		else if (status === "failed") this.#failed += delta;
	}

	/** 子流程入口 ID 为 `chainId` 的实例；没有时是 undefined。 */
	byChainId(chainId: string): LedgerChain | undefined {
		return this.#rows.get(this.#byChainId.get(chainId) ?? "");
	}

	/** 实例和它的各级下级里状态是运行中的个数；账本里没有它时是 0。 */
	runningIn(id: string): number {
		return this.#runningIn.get(id) ?? 0;
	}

	/** 实例的直接子实例，按 `(started_at, id)` 升序。 */
	childrenOf(id: string): LedgerChain[] {
		return (this.#children.get(id) ?? []).map((child) => this.#rows.get(child) as LedgerChain);
	}

	/**
	 * 实例和它直接或间接启动的子实例：按层展开，队首的子实例按 {@link RunChains.childrenOf} 的顺序接到队尾；
	 * 账本里没有它时是空的。
	 */
	subtree(id: string): LedgerChain[] {
		const root = this.#rows.get(id);
		if (!root) return [];
		const out = [root];
		for (let i = 0; i < out.length; i++) {
			for (const child of this.childrenOf((out[i] as LedgerChain).id)) out.push(child);
		}
		return out;
	}

	/** 链实例和它的各级上级（从它自己往上）；账本里没有它时是空的。 */
	ancestry(id: string): LedgerChain[] {
		const out: LedgerChain[] = [];
		for (let c = this.#rows.get(id); c; ) {
			out.push(c);
			c = c.parentChainInstanceId === null ? undefined : this.#rows.get(c.parentChainInstanceId);
		}
		return out;
	}
}

/**
 * 一步里每个运行的账本；第一次要用时才建（已有的运行从库里读），触发时从空开始。
 * 账本还没建时发生的写入不用记（{@link RunLedgers.note}）：建账本是在这些写入之后、同一个事务里读库，读到的已经含它们。
 */
export class RunLedgers {
	readonly #byRun = new Map<string, RunChains>();

	/**
	 * 本步写了一个链实例（启动子流程实例时只在保存点没有回滚、插入没有被 `onConflictDoNothing` 吞掉才算写进了库）；
	 * 账本已经建了就记下，还没建就什么都不做：建的时候从库里读，读到的已经含这次写入。
	 */
	note(runId: string, row: LedgerSource): void {
		this.#byRun.get(runId)?.put(row);
	}

	/** 新运行：这一步自己写它的链实例，账本从空开始、不查库。 */
	begin(step: Pick<Step, "tx" | "beforeCommit">, runId: string): RunChains {
		const chains = new RunChains();
		this.#byRun.set(runId, chains);
		watch(step, runId, chains);
		return chains;
	}

	/** 已有的运行：第一次要用时从库里读（不含 `params`），读到的账本这一步里一直用。 */
	async of(step: Pick<Step, "tx" | "beforeCommit">, runId: string): Promise<RunChains> {
		const known = this.#byRun.get(runId);
		if (known) return known;
		const chains = new RunChains();
		for (const row of await loadChains(step.tx, runId)) chains.put(row);
		this.#byRun.set(runId, chains);
		watch(step, runId, chains);
		return chains;
	}
}

/** 提交之前核对的列（自己写一份，不从 `ledgerColumns` 推：账本少选一列时，核对不能跟着少看）。 */
const COMPARED: ReadonlyArray<keyof LedgerChain> = [
	"id",
	"chainId",
	"parentChainInstanceId",
	"status",
	"depth",
	"startedAt",
	"stopTaskId",
];

/**
 * 建账本时读本运行的链实例（不含 `params`），在这一步的事务里读；不排序：账本记下每个实例时自己按 `(started_at, id)` 排好兄弟的先后。
 *
 * 读的时候不加行锁（不带 `for update`）：这一步是在进程内的互斥执行里进行的，控制面是单实例，这一步里没有别的写者会改这个运行的链实例
 * （停止子流程节点、链结束、启动子流程实例写这张表都在同一个互斥执行里）。以后要让多个控制面实例同时跑时，账本加载时读链实例要带 `for update`，
 * 否则多个实例可能同时停止同一个子流程，或者停止和记链结束同时发生，账本和库就对不上；到时也要同步改 write-sites 测试里登记的行锁。
 */
async function loadChains(tx: Tx, runId: string): Promise<LedgerChain[]> {
	return tx.select(ledgerColumns).from(chainInstances).where(eq(chainInstances.runId, runId));
}

/** 测试里：提交之前核对账本和库。 */
function watch(step: Pick<Step, "tx" | "beforeCommit">, runId: string, chains: RunChains): void {
	if (process.env[VERIFY_RUN_CHAINS_ENV] !== "1") return;
	step.beforeCommit.push(async (last) => {
		// 核对用整行，不用账本的那几列：账本漏选一列时也看得出来。
		const rows = await last.tx
			.select()
			.from(chainInstances)
			.where(eq(chainInstances.runId, runId))
			.orderBy(asc(chainInstances.depth), asc(chainInstances.startedAt), asc(chainInstances.id));
		const problem = describeMismatch(rows, chains);
		if (problem !== undefined) throw new Error(`run ${runId}: 链实例账本和库对不上：${problem}`);
	});
}

/** 账本和库里的行对得上返回 undefined，否则说哪里对不上。 */
export function describeMismatch(rows: LedgerChain[], chains: RunChains): string | undefined {
	if (rows.length !== chains.size) return `库里 ${rows.length} 行，账本 ${chains.size} 行`;
	let running = 0;
	let failed = 0;
	for (const row of rows) {
		if (row.status === "running") running++;
		if (row.status === "failed") failed++;
		const mine = chains.get(row.id);
		if (!mine) return `账本里没有 ${row.id}`;
		for (const key of COMPARED) {
			const a = row[key];
			const b = mine[key];
			const same = a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
			if (!same) return `${row.id} 的 ${key}：库里 ${String(a)}，账本 ${String(b)}`;
		}
	}
	if (running !== chains.running) return `运行中：库里 ${running}，账本 ${chains.running}`;
	if (failed !== chains.failed) return `失败：库里 ${failed}，账本 ${chains.failed}`;
	return describeFamilyMismatch(rows, chains);
}

/**
 * 父子关系对得上返回 undefined：`rows` 是库里的行，已按 `depth, started_at, id` 排好；
 * 每个实例的子实例顺序、各级下级里运行中的个数、同一个入口 ID 取哪个实例，都从这些行自己算出来再和账本比。
 */
function describeFamilyMismatch(rows: LedgerChain[], chains: RunChains): string | undefined {
	const kids = new Map<string, string[]>();
	const first = new Map<string, string>();
	for (const row of rows) {
		if (row.parentChainInstanceId !== null) {
			kids.set(row.parentChainInstanceId, [...(kids.get(row.parentChainInstanceId) ?? []), row.id]);
		}
		if (!first.has(row.chainId)) first.set(row.chainId, row.id);
	}
	const statusOf = new Map(rows.map((r) => [r.id, r.status] as const));
	/** 一个实例和它的各级下级里运行中的个数（从行里直接数，不用账本的计数）。 */
	const countRunning = (id: string): number => {
		let total = 0;
		const stack = [id];
		for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
			if (statusOf.get(at) === "running") total++;
			stack.push(...(kids.get(at) ?? []));
		}
		return total;
	};
	for (const row of rows) {
		const mine = chains.childrenOf(row.id).map((c) => c.id);
		const theirs = kids.get(row.id) ?? [];
		if (mine.join() !== theirs.join()) {
			return `${row.id} 的子实例：库里 ${theirs.join()}，账本 ${mine.join()}`;
		}
		const count = countRunning(row.id);
		if (count !== chains.runningIn(row.id)) {
			return `${row.id} 和下级里运行中的个数：库里 ${count}，账本 ${chains.runningIn(row.id)}`;
		}
	}
	for (const [chainId, id] of first) {
		if (chains.byChainId(chainId)?.id !== id) {
			return `入口 ${chainId} 的实例：库里 ${id}，账本 ${chains.byChainId(chainId)?.id}`;
		}
	}
	return undefined;
}
