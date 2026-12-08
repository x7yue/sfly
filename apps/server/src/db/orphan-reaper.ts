// 清理握手认证遗留的数据库连接。
import pg from "pg";
import { type AuthBorrowGate, type DbTimers, type Orphan, REAL_DB_TIMERS } from "./auth-gate.js";

export interface ReaperConnection {
	query(text: string, values: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
	close(): void;
}

/** 一次建连：从开始建连起就能取消；取消之后 `connection` 要结清（失败，或者给出已关闭的连接）。 */
export interface ReaperAttempt {
	connection: Promise<ReaperConnection>;
	cancel(): void;
}

export interface OrphanReaperOptions {
	gate: AuthBorrowGate;
	open: () => ReaperAttempt;
	now?: () => number;
	timers?: DbTimers;
	onLog?: (message: string) => void;
	intervalMs?: number;
	statementMs?: number;
	graceMs?: number;
	reconnectMinMs?: number;
	reconnectMaxMs?: number;
	answeredErrorRounds?: number;
}

export const ORPHAN_REAPER_DEFAULTS = {
	intervalMs: 1_000,
	statementMs: 250,
	graceMs: 100,
	reconnectMinMs: 250,
	reconnectMaxMs: 2_000,
	answeredErrorRounds: 60,
} as const;

/**
 * 数据库恢复应答之后，遗留的连接最迟在这段时间（毫秒）内清完。组成：
 * 专用连接重连的退避封顶（`reconnectMaxMs`）+ 两轮核对（每轮 = 一个间隔 `intervalMs` + 一条语句的时限 `statementMs`：
 * 第一轮核出已退出的，第二轮处理结束请求之后才退出的）+ 100 毫秒的余量。
 */
export const ORPHAN_RECOVERY_BOUND_MS =
	ORPHAN_REAPER_DEFAULTS.reconnectMaxMs +
	2 * (ORPHAN_REAPER_DEFAULTS.intervalMs + ORPHAN_REAPER_DEFAULTS.statementMs) +
	100;

export function reaperConnection(connectionString: string): () => ReaperAttempt {
	return () => {
		const client = new pg.Client({ connectionString });
		client.on("error", () => {});
		let closed = false;
		const close = (): void => {
			if (closed) return;
			closed = true;
			const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } })
				.connection?.stream;
			if (stream) stream.destroy();
			else void client.end().catch(() => {});
		};
		const connection = client.connect().then(
			(): ReaperConnection => ({
				query: client.query.bind(client) as ReaperConnection["query"],
				close,
			}),
			(error: unknown) => {
				close();
				throw error;
			},
		);
		return { connection, cancel: close };
	};
}

const STUCK_LOG_EVERY = 60;

type Outcome<T> =
	| { kind: "value"; value: T }
	| { kind: "error"; error: unknown }
	| { kind: "silent" };

function answeredByServer(error: unknown): boolean {
	if (error instanceof pg.DatabaseError) return true;
	const { code, severity } = (error ?? {}) as { code?: unknown; severity?: unknown };
	return typeof code === "string" && typeof severity === "string";
}

export class OrphanReaper {
	readonly #gate: AuthBorrowGate;
	readonly #open: () => ReaperAttempt;
	readonly #now: () => number;
	readonly #timers: DbTimers;
	readonly #log: (message: string) => void;
	readonly #settings: Required<
		Pick<
			OrphanReaperOptions,
			| "intervalMs"
			| "statementMs"
			| "graceMs"
			| "reconnectMinMs"
			| "reconnectMaxMs"
			| "answeredErrorRounds"
		>
	>;
	readonly #unwatch: () => void;
	readonly #unverifiable = new Map<number, number>();
	readonly #stuck = new Map<number, number>();
	readonly #pinned = new WeakMap<Orphan, string>();
	#connection: ReaperConnection | undefined;
	#attempt: ReaperAttempt | undefined;
	#backoff = 0;
	#closed = false;
	#loop: Promise<void> | undefined;
	#sleeping: { handle: unknown; wake: () => void } | undefined;
	readonly #waiting = new Set<() => void>();

	constructor(options: OrphanReaperOptions) {
		this.#gate = options.gate;
		this.#open = options.open;
		this.#now = options.now ?? (() => performance.now());
		this.#timers = options.timers ?? REAL_DB_TIMERS;
		this.#log = options.onLog ?? (() => {});
		this.#settings = {
			intervalMs: options.intervalMs ?? ORPHAN_REAPER_DEFAULTS.intervalMs,
			statementMs: options.statementMs ?? ORPHAN_REAPER_DEFAULTS.statementMs,
			graceMs: options.graceMs ?? ORPHAN_REAPER_DEFAULTS.graceMs,
			reconnectMinMs: options.reconnectMinMs ?? ORPHAN_REAPER_DEFAULTS.reconnectMinMs,
			reconnectMaxMs: options.reconnectMaxMs ?? ORPHAN_REAPER_DEFAULTS.reconnectMaxMs,
			answeredErrorRounds:
				options.answeredErrorRounds ?? ORPHAN_REAPER_DEFAULTS.answeredErrorRounds,
		};
		this.#unwatch = this.#gate.watch(() => this.#wake());
		this.#wake();
	}

	get running(): boolean {
		return this.#loop !== undefined;
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#unwatch();
		this.#sleeping?.wake();
		for (const giveUp of [...this.#waiting]) giveUp();
		this.#drop();
		await this.#loop;
	}

	#wake(): void {
		if (this.#closed || this.#loop !== undefined || this.#gate.orphans === 0) return;
		this.#loop = this.#run().finally(() => {
			this.#loop = undefined;
			this.#drop();
			if (!this.#closed && this.#gate.orphans > 0) this.#wake();
		});
	}

	async #run(): Promise<void> {
		await Promise.resolve();
		while (!this.#closed && this.#gate.orphans > 0) {
			const delay = await this.#round();
			await this.#sleep(delay);
		}
	}

	#sleep(ms: number): Promise<void> {
		if (this.#closed) return Promise.resolve();
		return new Promise((resolve) => {
			const wake = (): void => {
				this.#timers.clear(handle);
				this.#sleeping = undefined;
				resolve();
			};
			const handle = this.#timers.set(wake, ms);
			this.#sleeping = { handle, wake };
		});
	}

	#drop(): void {
		this.#attempt?.cancel();
		this.#connection?.close();
		this.#connection = undefined;
	}

	#within<T>(work: Promise<T>): Promise<Outcome<T>> {
		return new Promise((resolve) => {
			const finish = (outcome: Outcome<T>): void => {
				this.#timers.clear(handle);
				this.#waiting.delete(giveUp);
				resolve(outcome);
			};
			const giveUp = (): void => finish({ kind: "silent" });
			const handle = this.#timers.set(giveUp, this.#settings.statementMs);
			this.#waiting.add(giveUp);
			work.then(
				(value) => finish({ kind: "value", value }),
				(error: unknown) => finish({ kind: "error", error }),
			);
		});
	}

	async #round(): Promise<number> {
		const { intervalMs, reconnectMinMs, reconnectMaxMs } = this.#settings;
		const orphans = this.#gate.orphanList();
		const lost = (): number => {
			this.#drop();
			this.#backoff = Math.min(reconnectMaxMs, Math.max(reconnectMinMs, this.#backoff * 2));
			return this.#backoff;
		};
		if (this.#connection === undefined) {
			let attempt: ReaperAttempt;
			try {
				attempt = this.#open();
			} catch {
				return lost();
			}
			this.#attempt = attempt;
			const opened = await this.#within(attempt.connection);
			if (opened.kind === "value") {
				this.#attempt = undefined;
				if (this.#closed) {
					opened.value.close();
					return intervalMs;
				}
				this.#connection = opened.value;
			} else {
				// 这次建连没有成功：取消它并等它结清，下一次才开始；建连的错误不算核实。
				attempt.cancel();
				await attempt.connection.then(
					(late) => late.close(),
					() => {},
				);
				this.#attempt = undefined;
				return lost();
			}
		}
		const connection = this.#connection;
		const pids = orphans.map((o) => o.pid);
		const seen = await this.#within(
			connection.query(
				"select pid, extract(epoch from backend_start)::text as started from pg_stat_activity where pid = any($1::int[]) and backend_type = 'client backend' and datname = current_database()",
				[pids],
			),
		);
		if (seen.kind === "silent") return lost();
		if (seen.kind === "error") {
			if (answeredByServer(seen.error)) return this.#unanswered(orphans, intervalMs);
			return lost();
		}
		this.#backoff = 0;
		const current = new Map(seen.value.rows.map((row) => [Number(row.pid), String(row.started)]));
		const due: Array<{ orphan: Orphan; started: string }> = [];
		for (const orphan of orphans) {
			this.#unverifiable.delete(orphan.pid);
			const now = current.get(orphan.pid);
			if (now === undefined) {
				this.#forget(orphan.pid);
				continue;
			}
			// 没有标识的以第一次核到的为准；标识对不上的不动。
			const known = orphan.started ?? this.#pinned.get(orphan);
			if (known === undefined) this.#pinned.set(orphan, now);
			else if (known !== now) {
				this.#forget(orphan.pid);
				continue;
			}
			if (this.#stuck.has(orphan.pid)) {
				const rounds = (this.#stuck.get(orphan.pid) ?? 0) + 1;
				this.#stuck.set(orphan.pid, rounds);
				if (rounds % STUCK_LOG_EVERY === 1) {
					this.#log("数据库里有遗留的连接没能结束");
				}
			}
			if (this.#now() - orphan.destroyedAt >= this.#settings.statementMs + this.#settings.graceMs) {
				due.push({ orphan, started: now });
			}
		}
		if (due.length > 0) {
			const ended = await this.#within(
				connection.query(
					"select pg_terminate_backend(a.pid) from pg_stat_activity a join unnest($1::int[], $2::text[]) as want(pid, started) on want.pid = a.pid where a.backend_type = 'client backend' and a.datname = current_database() and extract(epoch from a.backend_start)::text = want.started",
					[due.map((d) => d.orphan.pid), due.map((d) => d.started)],
				),
			);
			if (ended.kind === "silent") return lost();
			if (ended.kind === "error" && !answeredByServer(ended.error)) return lost();
			for (const { orphan } of due)
				if (!this.#stuck.has(orphan.pid)) this.#stuck.set(orphan.pid, 0);
		}
		return intervalMs;
	}

	#unanswered(orphans: Orphan[], delay: number): number {
		for (const orphan of orphans) {
			const rounds = (this.#unverifiable.get(orphan.pid) ?? 0) + 1;
			if (rounds >= this.#settings.answeredErrorRounds) {
				this.#log("数据库核实不了遗留的连接，不再等它们");
				this.#forget(orphan.pid);
			} else {
				this.#unverifiable.set(orphan.pid, rounds);
			}
		}
		return delay;
	}

	#forget(pid: number): void {
		this.#gate.removeOrphan(pid);
		this.#unverifiable.delete(pid);
		this.#stuck.delete(pid);
	}
}
