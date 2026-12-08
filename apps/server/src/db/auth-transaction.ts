// 处理握手认证的数据库访问。
import { sql } from "drizzle-orm";
import type pg from "pg";
import {
	type AuthBorrowGate,
	type DbTimers,
	type GateTicket,
	REAL_DB_TIMERS,
} from "./auth-gate.js";
import type { Db, Tx } from "./database.js";
import { isBusy } from "./engine-waits.js";
import { withBorrowLimit } from "./transaction-context.js";

/** 认证没有做完，没有结果。 */
export class AuthAborted extends Error {
	constructor(options?: ErrorOptions) {
		super("authentication did not finish in time", options);
		this.name = "AuthAborted";
	}
}

/** 认证每一步的默认等待：借连接、单条语句、收尾的余量。认证和容量推算都读这一处。 */
export const DEFAULT_AUTH_WAITS = {
	borrowMs: 250,
	statementMs: 250,
	epsilonMs: 235,
} as const;

export interface AuthTransactionOptions {
	deadline: number;
	gate: AuthBorrowGate;
	borrowMs: number;
	statementMs: number;
	signal?: AbortSignal;
	now?: () => number;
	timers?: DbTimers;
}

function hasCode(error: unknown, code: string): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if ((e as { code?: unknown }).code === code) return true;
	}
	return false;
}

export function isAuthAborted(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if (e instanceof AuthAborted) return true;
	}
	return false;
}

/** 认证没有做完，网关回「稍后重试」。 */
export function isAuthBusy(error: unknown): boolean {
	return isAuthAborted(error) || isBusy(error);
}

const TRANSACTION_TIMEOUT = "25P04";

/** 借到的连接出错不影响控制面运行。 */
const ignoreConnectionError = (): void => {};

interface RunState {
	dead: boolean;
	failed: boolean;
	failure?: unknown;
	finished: boolean;
	released: boolean;
	held?: { client: pg.PoolClient; ticket: GateTicket };
	/** 连接的标识，开始事务时取到。 */
	backendStarted?: string;
	controller: AbortController;
}

const stoppedOf = (state: RunState): boolean => state.dead || state.controller.signal.aborted;

function clock(options: AuthTransactionOptions): number {
	return options.now === undefined ? performance.now() : options.now();
}

export class AuthCheck {
	#limit = 0;

	constructor(
		private readonly run?: { tx: Tx; options: AuthTransactionOptions; state: RunState },
	) {}

	async begin(): Promise<void> {
		const run = this.run;
		if (run === undefined) return;
		const remaining = run.options.deadline - clock(run.options);
		if (stoppedOf(run.state) || remaining < 1) throw new AuthAborted();
		this.#limit = Math.max(1, Math.floor(Math.min(run.options.statementMs, remaining)));
		const { rows } = await run.tx.execute<{ started: string | null }>(
			sql`select case when current_setting('transaction_timeout', true) is null then null else set_config('transaction_timeout', ${`${Math.ceil(remaining)}ms`}, true) end, set_config('lock_timeout', ${`${this.#limit}ms`}, true), set_config('statement_timeout', ${`${this.#limit}ms`}, true), (select extract(epoch from backend_start)::text from pg_stat_activity where pid = pg_backend_pid()) as started`,
		);
		const started = rows[0]?.started;
		if (typeof started === "string") run.state.backendStarted = started;
	}

	async step(): Promise<void> {
		const run = this.run;
		if (run === undefined) return;
		if (stoppedOf(run.state)) throw new AuthAborted();
		const left = run.options.deadline - clock(run.options);
		if (left <= 0) throw new AuthAborted();
		if (left < this.#limit) {
			this.#limit = Math.max(1, Math.floor(left));
			await run.tx.execute(
				sql`select set_config('lock_timeout', ${`${this.#limit}ms`}, true), set_config('statement_timeout', ${`${this.#limit}ms`}, true)`,
			);
		}
	}
}

function destroyConnection(client: pg.PoolClient): void {
	const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection
		?.stream;
	if (stream) stream.destroy();
	else void (client as unknown as { end(): Promise<void> }).end().catch(() => {});
}

/** 在一个事务里完成整个认证；没有做完时抛 {@link AuthAborted}。 */
export async function authTransaction<T>(
	db: Db,
	options: AuthTransactionOptions,
	work: (tx: Tx, check: AuthCheck) => Promise<T>,
): Promise<T> {
	const { deadline, gate, borrowMs, signal } = options;
	const timers = options.timers ?? REAL_DB_TIMERS;
	if (signal?.aborted || clock(options) >= deadline) throw new AuthAborted();

	const state: RunState = {
		dead: false,
		failed: false,
		finished: false,
		released: false,
		controller: new AbortController(),
	};

	const expire = (): void => {
		if (state.finished) return;
		state.dead = true;
		state.controller.abort(new AuthAborted());
		if (state.held === undefined || state.released) return;
		const { client, ticket } = state.held;
		const pid = (client as unknown as { processID?: number | null }).processID;
		if (typeof pid === "number") gate.addOrphan(pid, clock(options), state.backendStarted);
		destroyConnection(client);
		ticket.settle();
	};
	const onSignal = (): void => state.controller.abort(new AuthAborted());
	signal?.addEventListener("abort", onSignal, { once: true });
	const timer = timers.set(expire, Math.max(0, deadline - clock(options)));

	const claim = (client: pg.PoolClient, ticket: GateTicket): void => {
		if (stoppedOf(state) || clock(options) >= deadline) throw new AuthAborted();
		client.on("error", ignoreConnectionError);
		const release = client.release.bind(client) as (error?: Error | boolean) => void;
		client.release = (error?: Error | boolean) => {
			state.released = true;
			client.off("error", ignoreConnectionError);
			release(error);
		};
		state.held = { client, ticket };
	};

	const inside = async (tx: Tx): Promise<T> => {
		const check = new AuthCheck({ tx, options, state });
		await check.begin();
		return work(tx, check);
	};

	try {
		const result = await withBorrowLimit(
			borrowMs,
			() =>
				db.transaction(async (tx) => {
					try {
						return await inside(tx);
					} catch (error) {
						if (!state.failed) {
							state.failed = true;
							state.failure = error;
						}
						throw error;
					}
				}),
			{ gate, signal: state.controller.signal, claim },
		);
		if (stoppedOf(state) || clock(options) >= deadline) throw new AuthAborted();
		return result;
	} catch (error) {
		const thrown = state.failed ? state.failure : error;
		if (isAuthAborted(thrown)) throw thrown;
		if (state.dead || hasCode(thrown, TRANSACTION_TIMEOUT))
			throw new AuthAborted({ cause: thrown });
		throw thrown;
	} finally {
		state.finished = true;
		timers.clear(timer);
		signal?.removeEventListener("abort", onSignal);
		if (state.held !== undefined && !state.released) state.held.client.release(true);
	}
}
