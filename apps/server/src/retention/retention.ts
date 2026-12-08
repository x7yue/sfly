import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import {
	apiTokens,
	artifacts,
	feishuMessages,
	runs,
	taskActionNames,
	taskActionSummaries,
	taskActions,
	tasks,
} from "../db/schema.js";
import { runVaults } from "../db/vault-schema.js";
import { isLockTimeout } from "../sessions/session-store.js";

/** 日志和产物的默认保留期：30 天。 */
const DEFAULT_RETENTION_DAYS = 30;

/** 每次清理最多处理的运行数（剩下的下次扫描继续）。 */
const BATCH = 100;

/** {@link Retention.isPurgedAfterWait} 和清理的每个事务最多等多久（毫秒）。 */
const DEFAULT_PURGE_WAIT_MS = 3_000;

/**
 * 日志和产物的保留期清理（#18）：运行结束超过保留期后，删除它的日志目录 `logs/<run_id>/`、
 * 产物目录 `artifacts/<run_id>/` 和产物记录，这个运行的飞书投递记录（ADR 0020），以及它的任务的动作明细、每种名称的
 * 计数和动作摘要（规格 #345），它的任务的任务凭据（`api_tokens` 里种类为 `task` 的行，任务早已结束，凭据早就无效，#492），
 * 并在 `runs.purged_at` 记下清理时间。
 * 运行本身、任务状态和输出都保留。是否到期只按注入的时钟判断，测试推进手动时钟即可。
 */
export class Retention {
	#sweeping: Promise<number> | undefined;
	/** 正在等清理提交的核对（{@link isPurgedAfterWait}）：同一个运行同时只发一次。 */
	readonly #waiting = new Map<string, Promise<boolean>>();

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			dataDir: string;
			/** 保留天数，默认 {@link DEFAULT_RETENTION_DAYS}。 */
			retentionDays?: number;
			/** {@link Retention.isPurgedAfterWait} 和清理的每个事务最多等多久（毫秒），默认 {@link DEFAULT_PURGE_WAIT_MS}。 */
			purgeWaitMs?: number;
			/** 某个运行这一轮没有处理完、留到下一轮时调用（只带运行 ID）。 */
			onPostponed?: (runId: string) => void;
			/**
			 * 拿着这个运行的闸门做清理（`RunSecrets.deleting`，#505：Agent 一直没回来，保留期就是删除副本的上限）：
			 * `work` 返回删没删副本，提交之后、放开闸门之前它记下已删除；上报的准入和写入不会插在中间。
			 */
			deletingVault: (runId: string, work: () => Promise<boolean>) => Promise<boolean>;
		},
	) {}

	get retentionMs(): number {
		return (this.deps.retentionDays ?? DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000;
	}

	/** 清理到期的运行，返回这一轮清理完成了几个；上一次扫描还没结束时等它结束。 */
	sweep(): Promise<number> {
		this.#sweeping ??= this.#sweep().finally(() => {
			this.#sweeping = undefined;
		});
		return this.#sweeping;
	}

	/** 等正在进行的扫描结束（关闭控制面前调用）。 */
	async idle(): Promise<void> {
		await this.#sweeping?.catch(() => {});
	}

	/** 运行的日志和产物是否已被清理（清理已经开始处理的也算）。 */
	async isPurged(runId: string): Promise<boolean> {
		const [row] = await this.deps.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.id, runId), or(isNotNull(runs.purgedAt), isNotNull(runs.purgeStartedAt))));
		return row !== undefined;
	}

	/**
	 * 日志文件有问题（不见了、变短了）、而 {@link isPurged} 还说没清理时，再核对一次这个运行是不是正在被清理（#734 的审查）：
	 * 没有问题的请求不多查任何东西；清理已经开始时直接回「已清理」。
	 *
	 * 等不到结果就按「已清理」处理（回 `expired`）；核对到没有在清理，文件真的不在了，照常说文件的问题。
	 */
	async isPurgedAfterWait(runId: string): Promise<boolean> {
		if (await this.isPurged(runId)) return true;
		// 同一个运行同时有很多读日志的请求在等时共用一次核对：每个等着的核对占着一个数据库连接（连接池只有 10 个），
		// 一批请求各占一个，会把连接池占满、挡住别的请求。后来的请求拿到的是这一次核对的结果。
		const running = this.#waiting.get(runId);
		if (running) return running;
		const check = this.#purgedAfterWait(runId).finally(() => this.#waiting.delete(runId));
		this.#waiting.set(runId, check);
		return check;
	}

	async #purgedAfterWait(runId: string): Promise<boolean> {
		const waitMs = this.deps.purgeWaitMs ?? DEFAULT_PURGE_WAIT_MS;
		try {
			return await this.deps.db.transaction(async (tx) => {
				await tx.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
				const [row] = await tx
					.select({ purgedAt: runs.purgedAt, purgeStartedAt: runs.purgeStartedAt })
					.from(runs)
					.where(eq(runs.id, runId))
					.for("key share");
				return row?.purgedAt != null || row?.purgeStartedAt != null;
			});
		} catch (error) {
			if (isLockTimeout(error)) return true;
			throw error;
		}
	}

	async #sweep(): Promise<number> {
		const now = this.deps.clock.now();
		const cutoff = new Date(now.getTime() - this.retentionMs);
		const due = await this.deps.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(isNull(runs.purgedAt), lt(runs.endedAt, cutoff)))
			.limit(BATCH);
		let handled = 0;
		for (const { id } of due) {
			try {
				let done = false;
				await this.deps.deletingVault(id, async () => {
					const outcome = await this.#purge(id, now);
					done = outcome.done;
					return outcome.vaultDeleted;
				});
				if (done) handled++;
			} catch (error) {
				// 这一个留到下一轮（清理的每一步都可以重做）；别的错误照常抛出。
				if (!isLockTimeout(error)) throw error;
				this.deps.onPostponed?.(id);
			}
		}
		return handled;
	}

	/**
	 * 清理一个运行：返回这一轮有没有清理完成、删没删它的加密副本。中途出错时，下一次扫描接着做完。
	 * 两个目录都删完（不管成败）才结束，出错时报第一个错误。
	 */
	async #purge(id: string, now: Date): Promise<{ done: boolean; vaultDeleted: boolean }> {
		if (!(await this.#start(id, now))) return { done: false, vaultDeleted: false };
		const removals = await Promise.allSettled(
			["logs", "artifacts"].map((dir) =>
				rm(join(this.deps.dataDir, dir, id), { recursive: true, force: true }),
			),
		);
		for (const removal of removals) if (removal.status === "rejected") throw removal.reason;
		const finished = await this.#finish(id, now);
		return { done: finished !== undefined, vaultDeleted: finished === true };
	}

	/** 清理的每一步等不到就留到下一轮。 */
	async #limitWait(tx: Tx): Promise<void> {
		const waitMs = this.deps.purgeWaitMs ?? DEFAULT_PURGE_WAIT_MS;
		await tx.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
	}

	/** 开始清理：记下开始的时间，之后日志和产物都显示已过期。已清理时返回 false。 */
	#start(id: string, now: Date): Promise<boolean> {
		return this.deps.db.transaction(async (tx) => {
			await this.#limitWait(tx);
			const [locked] = await tx
				.select({ purgedAt: runs.purgedAt })
				.from(runs)
				.where(eq(runs.id, id))
				.for("update");
			if (!locked || locked.purgedAt !== null) return false; // 选出来之后别处已经清理了
			await tx
				.update(runs)
				.set({ purgeStartedAt: sql`coalesce(${runs.purgeStartedAt}, ${now})` })
				.where(eq(runs.id, id));
			return true;
		});
	}

	/** 删记录、记下已清理；已清理时返回 undefined，否则返回删没删加密副本。 */
	#finish(id: string, now: Date): Promise<boolean | undefined> {
		return this.deps.db.transaction(async (tx) => {
			await this.#limitWait(tx);
			const [locked] = await tx
				.select({ purgedAt: runs.purgedAt })
				.from(runs)
				.where(eq(runs.id, id))
				.for("update");
			if (!locked || locked.purgedAt !== null) return undefined;
			const runTasks = tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.runId, id));
			await tx.delete(taskActions).where(inArray(taskActions.taskId, runTasks));
			await tx.delete(taskActionNames).where(inArray(taskActionNames.taskId, runTasks));
			await tx.delete(taskActionSummaries).where(inArray(taskActionSummaries.taskId, runTasks));
			await tx
				.delete(apiTokens)
				.where(and(eq(apiTokens.kind, "task"), inArray(apiTokens.taskId, runTasks)));
			await tx.delete(artifacts).where(eq(artifacts.runId, id));
			await tx.delete(feishuMessages).where(eq(feishuMessages.runId, id));
			const vaults = await tx.delete(runVaults).where(eq(runVaults.runId, id)).returning();
			await tx
				.update(runs)
				.set({
					purgedAt: now,
					...(vaults.length > 0 && { vaultDeletedAt: now }),
				})
				.where(eq(runs.id, id));
			return vaults.length > 0;
		});
	}
}
