// 清理握手认证遗留的数据库连接。
import pg from "pg";
import { type AuthBorrowGate, type DbTimers, type Orphan, REAL_DB_TIMERS } from "./auth-gate.js";

export interface ReaperConnection {
	query(text: string, values: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
	close(): void;
}

export interface OrphanReaperOptions {
	gate: AuthBorrowGate;
	open: () => Promise<ReaperConnection>;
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

export function reaperConnection(connectionString: string): () => Promise<ReaperConnection> {
	return async () => {
		const client = new pg.Client({ connectionString });
		client.on("error", () => {});
		const close = (): void => {
			const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } })
				.connection?.stream;
			if (stream) stream.destroy();
			else void client.end().catch(() => {});
		};
		try {
			await client.connect();
		} catch (error) {
			close();
			throw error;
		}
		return { query: client.query.bind(client) as ReaperConnection["query"], close };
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
	readonly #open: () => Promise<ReaperConnection>;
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
	#connection: ReaperConnection | undefined;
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
			const attempt = Promise.resolve().then(this.#open);
			const opened = await this.#within(attempt);
			if (opened.kind === "silent")
				attempt.then(
					(late) => late.close(),
					() => {},
				);
			if (opened.kind === "value") {
				if (this.#closed) {
					opened.value.close();
					return intervalMs;
				}
				this.#connection = opened.value;
			} else {
				if (opened.kind === "error") {
					if (answeredByServer(opened.error)) return this.#unanswered(orphans, lost());
				}
				return lost();
			}
		}
		const connection = this.#connection;
		const pids = orphans.map((o) => o.pid);
		const seen = await this.#within(
			connection.query(
				"select pid from pg_stat_activity where pid = any($1::int[]) and backend_type = 'client backend' and datname = current_database()",
				[pids],
			),
		);
		if (seen.kind === "silent") return lost();
		if (seen.kind === "error") {
			if (answeredByServer(seen.error)) return this.#unanswered(orphans, intervalMs);
			return lost();
		}
		this.#backoff = 0;
		const alive = new Set(seen.value.rows.map((row) => Number(row.pid)));
		const due: Orphan[] = [];
		for (const orphan of orphans) {
			this.#unverifiable.delete(orphan.pid);
			if (!alive.has(orphan.pid)) {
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
				due.push(orphan);
			}
		}
		if (due.length > 0) {
			const ended = await this.#within(
				connection.query("select pg_terminate_backend(pid) from unnest($1::int[]) as pid", [
					due.map((o) => o.pid),
				]),
			);
			if (ended.kind === "silent") return lost();
			if (ended.kind === "error" && !answeredByServer(ended.error)) return lost();
			for (const orphan of due) if (!this.#stuck.has(orphan.pid)) this.#stuck.set(orphan.pid, 0);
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
