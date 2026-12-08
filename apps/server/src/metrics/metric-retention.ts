import { and, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { metricSeries, runs } from "../db/schema.js";
import { isLockTimeout } from "../sessions/session-rows.js";

/** 指标的默认保留期：30 天（与日志、产物的保留期分开配置）。 */
const DEFAULT_METRIC_RETENTION_DAYS = 30;
/** 清理的每个事务最多等多久（毫秒）：等不到就留到下一轮。 */
const DEFAULT_SWEEP_WAIT_MS = 3_000;
/** 除了今天，提前创建之后几天的分区。 */
const PARTITION_DAYS_AHEAD = 2;

const DAY_MS = 86_400_000;
/** 每次扫描最多判定过期的运行数（剩下的下次扫描继续）。 */
const BATCH = 100;
const PARENT = "metric_segments";
const PARTITION_NAME = /^metric_segments_(\d{4})(\d{2})(\d{2})$/;

/**
 * 指标保留期与分区维护（#32，ADR 0009）：`metric_segments` 按天（UTC）分区。
 * 这里的时间都是控制面时间（ADR 0018，#174）：点的控制面时间由 Agent 的单调时钟读数折算（见 TaskMetrics），
 * Agent 时间不参与分区和过期判断，Agent 时间异常不会建出离谱日期的分区，也不会让数据提前过期或永不过期。
 *
 * - 周期扫描（与日志、产物的保留期清理共用）提前创建今天和之后 {@link PARTITION_DAYS_AHEAD} 天的分区，
 *   并删除整天都早于「现在 − 保留期」的分区；是否到期只按注入的时钟判断。
 * - 接收的点只接受控制面时间落在「现在 − 保留期」到最后一个提前创建的分区结束之间的（{@link accepts}）：
 *   排队太久、已经过了保留期的点不再写入。这个范围内、还不存在的过去日期的分区
 *   （例如 Agent 断线期间排队的点）在写入时按需创建（{@link ensurePartition}）。
 * - 运行结束超过保留期后判定为「已过保留期」：删除它的指标摘要（`metric_series`），记下 `runs.metrics_purged_at`，
 *   摘要、目录、序列接口据此返回已过保留期（{@link isExpired}），之后迟到的点直接丢弃、不再写回。
 *   它的原始数据随所在的整天分区删除（最晚再过一天），在此之前也不再对外提供。
 * - 运行的数据只要有一部分被删除，它就是「已过保留期」：删除分区时，在同一个事务里把在这个分区里有数据的运行
 *   一并标记（跨天的运行开头几天先到期时，不会出现没有提示的空洞）；内存里还没写库的段若落在已整天过期的日期
 *   （{@link dayExpired}，与删除分区同一判定），写入时不再重建分区，而是同样把运行标记为已过保留期（见 TaskMetrics）。
 * - 已知存在的分区缓存在内存里；删除分区时同时移出缓存。分区被别处删除时，写入失败后调用
 *   {@link forgetPartitions} 再重试。
 */
export class MetricRetention {
	#partitions = new Map<number, Promise<void>>();
	#sweeping: Promise<void> | undefined;

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			/** 保留天数，默认 {@link DEFAULT_METRIC_RETENTION_DAYS}。 */
			retentionDays?: number;
			/** 清理的每个事务最多等多久（毫秒），默认 {@link DEFAULT_SWEEP_WAIT_MS}。 */
			sweepWaitMs?: number;
			/** 这一轮清理因为等不到而留到下一轮时调用。 */
			onPostponed?: () => void;
		},
	) {}

	get retentionMs(): number {
		return (this.deps.retentionDays ?? DEFAULT_METRIC_RETENTION_DAYS) * DAY_MS;
	}

	/** 控制面时间为 Unix 秒 t 的点是否在可接收的时间范围内。 */
	accepts(t: number): boolean {
		const now = this.deps.clock.now().getTime();
		const ms = t * 1000;
		return ms >= now - this.retentionMs && ms < dayOf(now) + (PARTITION_DAYS_AHEAD + 1) * DAY_MS;
	}

	/** Unix 秒 t 所在那一天（UTC）是否整天早于「现在 − 保留期」：这天的分区已经（或将被）扫描删除。 */
	dayExpired(t: number): boolean {
		return this.#dayExpired(dayOf(t * 1000), this.deps.clock.now().getTime());
	}

	#dayExpired(day: number, now: number): boolean {
		return day + DAY_MS <= now - this.retentionMs;
	}

	/** 确保 Unix 秒 t 所在那一天（UTC）的分区存在。 */
	ensurePartition(t: number): Promise<void> {
		return this.#ensure(dayOf(t * 1000));
	}

	/** 忘掉这些 Unix 秒所在日期的分区（写入因分区不存在而失败时），下次写入前重新创建。 */
	forgetPartitions(times: number[]): void {
		for (const t of times) this.#partitions.delete(dayOf(t * 1000));
	}

	/** 运行的指标是否已过保留期。 */
	async isExpired(runId: string): Promise<boolean> {
		const [row] = await this.deps.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.id, runId), isNotNull(runs.metricsPurgedAt)));
		return row !== undefined;
	}

	/** 提前创建分区、删除过期分区、判定过期的运行；上一次扫描还没结束时等它结束。 */
	sweep(): Promise<void> {
		this.#sweeping ??= this.#sweepRound().finally(() => {
			this.#sweeping = undefined;
		});
		return this.#sweeping;
	}

	/** 等正在进行的扫描结束（关闭控制面前调用）。 */
	async idle(): Promise<void> {
		await this.#sweeping?.catch(() => {});
	}

	async #sweepRound(): Promise<void> {
		try {
			await this.#sweep();
		} catch (error) {
			// 留到下一轮（清理的每一步都可以重做）；别的错误照常抛出。
			if (!isLockTimeout(error)) throw error;
			this.deps.onPostponed?.();
		}
	}

	/** 清理的每个事务的第一条语句：限定等待的时间。 */
	async #limitWait(tx: Tx): Promise<void> {
		const waitMs = this.deps.sweepWaitMs ?? DEFAULT_SWEEP_WAIT_MS;
		await tx.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
	}

	async #sweep(): Promise<void> {
		const now = this.deps.clock.now().getTime();
		for (let i = 0; i <= PARTITION_DAYS_AHEAD; i++) await this.#ensure(dayOf(now) + i * DAY_MS);
		const cutoff = now - this.retentionMs;
		const { rows } = await this.deps.db.execute<{ name: string }>(sql`
			select c.relname as name from pg_inherits i
				join pg_class c on c.oid = i.inhrelid
				join pg_class p on p.oid = i.inhparent
			where p.relname = ${PARENT}`);
		for (const { name } of rows) {
			const day = parseDay(name);
			if (day === undefined || !this.#dayExpired(day, now)) continue;
			this.#partitions.delete(day);
			await this.deps.db.transaction(async (tx) => {
				await this.#limitWait(tx);
				// 先取全部清理锁，再锁住分区，把在这里有数据的运行标为已过保留期，再删除分区。
				await lockMetricPurge(tx, "all");
				await tx.execute(sql.raw(`lock table "${name}" in access exclusive mode`));
				const { rows: affected } = await tx.execute<{ run_id: string }>(
					sql.raw(`select distinct run_id from "${name}"`),
				);
				const done = await purgeRunMetrics(
					tx,
					affected.map((r) => r.run_id),
					new Date(now),
					{ skipLocked: true },
				);
				if (!done) return; // 这个分区留到下一轮
				await tx.execute(sql.raw(`drop table "${name}"`));
			});
		}
		const due = await this.deps.db
			.select({ id: runs.id })
			.from(runs)
			.where(and(isNull(runs.metricsPurgedAt), lt(runs.endedAt, new Date(cutoff))))
			.limit(BATCH);
		if (due.length === 0) return;
		const ids = due.map((r) => r.id);
		await this.deps.db.transaction(async (tx) => {
			await this.#limitWait(tx);
			await purgeRunMetrics(tx, ids, new Date(now), { skipLocked: true });
		});
	}

	#ensure(day: number): Promise<void> {
		let created = this.#partitions.get(day);
		if (!created) {
			const from = new Date(day);
			const to = new Date(day + DAY_MS);
			created = this.deps.db
				.execute(
					sql.raw(
						`create table if not exists "${partitionName(day)}" partition of ${PARENT} ` +
							`for values from ('${from.toISOString()}') to ('${to.toISOString()}') ` +
							"with (toast_tuple_target = 128)",
					),
				)
				.then(() => {});
			this.#partitions.set(day, created);
			const pending = created;
			pending.catch(() => {
				if (this.#partitions.get(day) === pending) this.#partitions.delete(day);
			});
		}
		return created;
	}
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 写指标与清理指标用的建议锁的第一个键。 */
const METRIC_LOCK_CLASS = 0x6d657472;
const METRIC_LOCK_BUCKETS = 64;
const BUCKET_MASK = METRIC_LOCK_BUCKETS - 1;

/** 取锁次序：先取这把锁，再读或改运行的指标标记。 */
export async function lockMetricWrite(tx: Tx, runId: string, exclusive: boolean): Promise<void> {
	if (exclusive) {
		await tx.execute(
			sql`select pg_advisory_xact_lock(${METRIC_LOCK_CLASS}, hashtext(${runId}) & ${BUCKET_MASK})`,
		);
	} else {
		await tx.execute(
			sql`select pg_advisory_xact_lock_shared(${METRIC_LOCK_CLASS}, hashtext(${runId}) & ${BUCKET_MASK})`,
		);
	}
}

async function lockMetricPurge(tx: Tx, ids: string[] | "all"): Promise<void> {
	let buckets: number[];
	if (ids === "all") {
		buckets = Array.from({ length: METRIC_LOCK_BUCKETS }, (_, i) => i);
	} else {
		const { rows } = await tx.execute<{ b: number }>(
			sql`select distinct hashtext(id) & ${BUCKET_MASK} as b from unnest(${sql.param(ids)}::text[]) as id order by b`,
		);
		buckets = rows.map((r) => r.b);
	}
	for (const b of buckets) {
		await tx.execute(sql`select pg_advisory_xact_lock(${METRIC_LOCK_CLASS}, ${b})`);
	}
}

/**
 * 把这些运行标记为指标已过保留期并删除它们的摘要（已标记的不变）：先取清理锁，再标记。
 * `skipLocked`：有运行此刻被别处占用时，什么都不做、返回 false，调用方留到下一轮。
 */
export async function purgeRunMetrics(
	tx: Tx,
	ids: string[],
	at: Date,
	options: { skipLocked?: boolean } = {},
): Promise<boolean> {
	if (ids.length === 0) return true;
	await lockMetricPurge(tx, ids);
	const pending = and(inArray(runs.id, ids), isNull(runs.metricsPurgedAt));
	if (options.skipLocked) {
		const wanted = await tx.select({ id: runs.id }).from(runs).where(pending);
		const locked = await tx
			.select({ id: runs.id })
			.from(runs)
			.where(pending)
			.orderBy(runs.id)
			.for("no key update", { skipLocked: true });
		if (locked.length < wanted.length) return false;
	}
	await tx.update(runs).set({ metricsPurgedAt: at }).where(pending);
	await tx.delete(metricSeries).where(inArray(metricSeries.runId, ids));
	return true;
}

/** 毫秒时间戳所在那一天（UTC）的零点。 */
function dayOf(ms: number): number {
	return Math.floor(ms / DAY_MS) * DAY_MS;
}

function partitionName(day: number): string {
	return `${PARENT}_${new Date(day).toISOString().slice(0, 10).replaceAll("-", "")}`;
}

function parseDay(name: string): number | undefined {
	const m = PARTITION_NAME.exec(name);
	return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined;
}
