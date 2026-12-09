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

/**
 * 一个运行的链实例账本：只活在一个步里，步结束就丢。
 *
 * 账本 = 这个运行在库里的链实例（状态、父子关系）。本步里写 `chain_instances` 的只有四处（新建主链、启动子流程实例、停止、链结束），
 * 都经 {@link RunChains.put}，用库里 `returning` 回来的行更新自己，所以账本和库不会各说各话。
 * `put` 对同一个 ID 可以重复调用（后一次覆盖前一次、计数按差调整）。账本是在本步的写入之后才第一次读库建起来时，
 * 读到的已经是写入之后的最新状态，那些写入不用再记。
 */
export class RunChains {
	readonly #rows = new Map<string, LedgerChain>();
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
	}

	#count(status: ChainStatus, delta: number): void {
		if (status === "running") this.#running += delta;
		else if (status === "failed") this.#failed += delta;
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

/** 建账本时读本运行的链实例（不含 `params`），在这一步的事务里读，按 `depth, started_at, id` 排（`id` 只用来打破平局）。 */
async function loadChains(tx: Tx, runId: string): Promise<LedgerChain[]> {
	return tx
		.select(ledgerColumns)
		.from(chainInstances)
		.where(eq(chainInstances.runId, runId))
		.orderBy(asc(chainInstances.depth), asc(chainInstances.startedAt), asc(chainInstances.id));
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
	return undefined;
}
