import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import pg from "pg";
import { AuthBorrowGate, type GateTicket } from "./auth-gate.js";

/**
 * 事务上下文的探测（#455 第 1 项第 1 步，docs/ARCHITECTURE.md §6.10「事务进行中向连接池要连接」）：事务回调正在执行时，同一个异步上下文
 * 里有人向连接池要连接（`pool.query`，或者为另开一个事务 `pool.connect`），就是「事务里用了连接池」——今天的规定是事务里只用事务对象
 * （CODING_STANDARDS.md「数据库」），直接写在事务回调里的由 lint 拦，经过一层函数调用、在闭包里拿着连接池的拦不住（#380）。
 * 装在我们自己造的连接池和 db 实例上（#455 第 1 项第 3 步），不改任何调用处，也不改第三方类的原型：
 * - 开事务：{@link trackTransactions} 把 db 实例的 `transaction`（drizzle 公开的 `db.transaction`，顶层的事务都经它）换成包一层的：
 *   回调在一个标着「事务进行中」的异步上下文里执行，回调结束（提交或回滚之前）就不再算进行中。保存点走事务对象自己的
 *   `transaction`（drizzle 0.45 的 `NodePgTransaction.transaction`，另一个对象上的方法），不经这里，和以前一样；
 * - 连接池：{@link CheckedPool}（`pg.Pool` 的子类）的 `query`、`connect` 要连接时看当前的异步上下文是不是在进行中的事务里，
 *   是就报出来，带着调用位置。
 * 两样都由 `db/database.ts` 的 `databaseOn` 造（`openDatabase` 和测试的 `support/single-connection.ts` 用同一个造法）；
 * 别处不许自己造连接池或 drizzle 实例（lint 规则 `db-construction`）。
 *
 * 报出来之后怎么办由运行方式定（{@link POOL_IN_TRANSACTION_ENV}）：测试里抛 {@link PoolInTransactionError}（这次要连接失败），
 * 生产里保持今天的行为（照常给连接），交给 {@link onPoolInTransaction} 登记的处理记一条错误日志。
 *
 * 事务里调用的函数要用连接，只有两种写法（#455 第 1 项第 2 步）：显式传事务；或者经 {@link outsideTransaction} 写明有意独立，
 * 调用处写原因。没有「待定」这一档：测试里一跑到就当场定。
 */

/** 运行方式：`throw` 抛错（测试，vitest.config.ts 设的）；没有设置时照常给连接、报出来记日志（生产）。 */
export const POOL_IN_TRANSACTION_ENV = "SFLY_POOL_IN_TRANSACTION";
/**
 * 设了这个文件路径时，每报出一处就往里追加一行 JSON（调用位置和调用栈），每开一个记进上下文的事务也追加一行
 * （`{"open": 开事务的位置}`）：跑全量测试出清单、比较换装法前后记下的事务有没有变少用。
 */
const POOL_IN_TRANSACTION_LOG_ENV = "SFLY_POOL_IN_TRANSACTION_LOG";

/** 一次「事务进行中向连接池要连接」。 */
export interface PoolInTransaction {
	/** `query`：拿连接池直接查询；`connect`：从连接池取一条连接（另开一个事务就是这样）。 */
	kind: "query" | "connect";
	/**
	 * 调用位置：调用栈里第一个控制面源码（`apps/server/src/`，探测自己除外）的帧，没有时是第一个不在依赖、不在 Node 自己里的帧，
	 * 再没有时是第一个不是探测自己的帧。
	 * 调用栈含 `await` 的那几层（异步调用栈）：直接返回查询、没有 `await` 它的那一层函数不在里面，报出来的是再往外 `await` 的一层。
	 */
	site: string;
	stack: string;
}

/** 这条错误的固定关键字：在说明的开头，日志里按它统计（生产里只记日志，不抛）。 */
export const POOL_IN_TRANSACTION_CODE = "pool_in_transaction";

export class PoolInTransactionError extends Error {
	readonly code = POOL_IN_TRANSACTION_CODE;
	constructor(readonly event: PoolInTransaction) {
		super(
			`${POOL_IN_TRANSACTION_CODE}：事务进行中向连接池要连接（${event.kind}，${event.site}）：事务里只用事务对象，事务里调用的函数要么用事务（显式传 tx），` +
				"要么经 outsideTransaction 写明有意独立（#455，CODING_STANDARDS.md「数据库」）",
		);
		this.name = "PoolInTransactionError";
	}
}

/**
 * 事务回调正在执行的异步上下文；`open` 在回调结束时变成 false（回调里遗留的异步工作之后再要连接不算）。
 *
 * `tracking` 是另一件事，从 `db.transaction(...)` 被调用的那一刻起为 true、到这次事务结束（提交、回滚或失败）才变回 false：
 * 期间借出的连接记在 `borrowed` 里，事务结束还挂着的由 {@link trackTransactions} 替它还给连接池。两件事不能合成一个标记：
 * drizzle 开事务第一件事就是从连接池借连接（`connect`），那时回调还没开始——用 `open` 判「事务进行中」的那句会把它当成
 * 事务里向连接池要连接（{@link detected}），每次事务都报。
 */
interface Scope {
	tracking: boolean;
	open: boolean;
	/** 这次事务里借出、还没还的连接（`db.transaction` 自己借的那条，以及它有困难时没还的别的）。 */
	borrowed: Set<Borrowed>;
	/** 开这个事务的调用栈：只在出清单（设了 {@link POOL_IN_TRANSACTION_LOG_ENV}）时记，看报出来的一处是在谁开的事务里。 */
	openedAt?: string;
}

/** 一次借出；`release` 只会真的还一次，还了就从 {@link Scope.borrowed} 里去掉。 */
interface Borrowed {
	returned: boolean;
	release(error?: Error | boolean): void;
}

const scopes = new AsyncLocalStorage<Scope>();

const handlers = new Set<(event: PoolInTransaction) => void>();

/** 登记生产里的处理（记错误日志）；返回注销的函数。测试里抛错，不调这些处理。 */
export function onPoolInTransaction(handler: (event: PoolInTransaction) => void): () => void {
	handlers.add(handler);
	return () => handlers.delete(handler);
}

/**
 * 有意独立：`work` 在事务的上下文之外执行，里面向连接池要的连接不算「事务里用了连接池」，是另一条连接上的独立读写
 * （提交与否不随外面的事务）。只在确实要独立的地方用，调用处旁边写明原因（#455 第 1 项第 2 步）；要随事务的，显式传事务。
 * `work` 里起的异步工作也都在事务的上下文之外。
 */
export function outsideTransaction<T>(work: () => T): T {
	return scopes.exit(work);
}

/** 当前异步上下文是不是在一个进行中的事务回调里。 */
export function inTransaction(): boolean {
	return scopes.getStore()?.open === true;
}

/** 调用栈里的调用位置（{@link PoolInTransaction.site}）。 */
function siteOf(stack: string): string {
	const frames = stack
		.split("\n")
		.slice(1)
		.map((line) => line.trim().replace(/^at\s+/, ""));
	const own = (frame: string) => frame.includes("/src/db/transaction-context.");
	const source = frames.find((frame) => frame.includes("/apps/server/src/") && !own(frame));
	const outside = frames.find(
		(frame) => !frame.includes("node_modules") && !frame.includes("node:") && !own(frame),
	);
	const frame = source ?? outside ?? frames.find((f) => !own(f)) ?? "（没有调用栈）";
	return frame.replace(/^.*\/apps\/server\//, "").replace(/\)$/, "");
}

/** 此刻的调用栈。依赖（drizzle、pg）的帧就占了默认的 10 帧：多取一些，才拿得到调用它的控制面源码。 */
function deepStack(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 60;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack;
}

/** 报出一处：测试里抛错；生产里交给登记的处理。设了清单文件时追加一行。 */
function detected(kind: PoolInTransaction["kind"]): void {
	const stack = deepStack();
	const event: PoolInTransaction = { kind, site: siteOf(stack), stack };
	const log = process.env[POOL_IN_TRANSACTION_LOG_ENV];
	if (log) {
		const openedAt = scopes.getStore()?.openedAt;
		const record = openedAt
			? { ...event, transaction: siteOf(openedAt), transactionStack: openedAt }
			: event;
		appendFileSync(log, `${JSON.stringify(record)}\n`);
	}
	if (process.env[POOL_IN_TRANSACTION_ENV] === "throw") throw new PoolInTransactionError(event);
	for (const handler of handlers) handler(event);
}

/** 这一次没拿到连接，什么都没有发生。 */
export class BorrowTimeoutError extends Error {
	constructor() {
		super("borrow timed out");
		this.name = "BorrowTimeoutError";
	}
}

export class BorrowBusyError extends BorrowTimeoutError {
	constructor() {
		super();
		this.name = "BorrowBusyError";
		this.message = "borrow slots are full";
	}
}

/** 沿着 `cause` 找 {@link BorrowTimeoutError}（drizzle 把底层的错误包了一层）。 */
export function isBorrowTimeout(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if (e instanceof BorrowTimeoutError) return true;
	}
	return false;
}

export interface BorrowGuard {
	gate: AuthBorrowGate;
	signal?: AbortSignal;
	claim?(client: pg.PoolClient, ticket: GateTicket): void;
}

/** `withBorrowLimit` 的范围：`work` 结束时 `active` 变成 false。 */
interface BorrowScope {
	ms: number;
	active: boolean;
	guard?: BorrowGuard;
}

const borrowScopes = new AsyncLocalStorage<BorrowScope>();

/** 范围内要连接拿不到时以 {@link BorrowTimeoutError} 失败。 */
export async function withBorrowLimit<T>(
	ms: number,
	work: () => Promise<T>,
	guard?: AuthBorrowGate | BorrowGuard,
): Promise<T> {
	const scope: BorrowScope = {
		ms,
		active: true,
		...(guard === undefined
			? {}
			: { guard: guard instanceof AuthBorrowGate ? { gate: guard } : guard }),
	};
	try {
		return await borrowScopes.run(scope, work);
	} finally {
		scope.active = false;
	}
}

/** 一次 `connect`。 */
function limitedConnect(
	ms: number,
	// biome-ignore lint/suspicious/noExplicitAny: 转交 pg.Pool.connect，参数和返回值原样
	connect: (...a: any[]) => any,
	// biome-ignore lint/suspicious/noExplicitAny: 同上
	args: any[],
	guard?: BorrowGuard,
	// biome-ignore lint/suspicious/noExplicitAny: 同上
): any {
	const callback =
		typeof args[0] === "function" ? (args[0] as (...a: unknown[]) => void) : undefined;
	let ticket: GateTicket | undefined;
	if (guard) {
		if (!guard.signal?.aborted) ticket = guard.gate.place();
		if (ticket === undefined) {
			const refusal = guard.signal?.aborted ? guard.signal.reason : new BorrowBusyError();
			if (callback) {
				queueMicrotask(() => callback(refusal, undefined, () => {}));
				return undefined;
			}
			return Promise.reject(refusal);
		}
	}
	let settled = false;
	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	const finish = (): boolean => {
		if (settled) return false;
		settled = true;
		clearTimeout(timer);
		if (onAbort) guard?.signal?.removeEventListener("abort", onAbort);
		return true;
	};
	const claimed = (client: pg.PoolClient): Error | undefined => {
		if (!ticket) return undefined;
		const mine = ticket;
		try {
			guard?.claim?.(client, mine);
		} catch (error) {
			mine.settle();
			client.release(true);
			return error as Error;
		}
		const release = client.release.bind(client) as (error?: Error | boolean) => void;
		client.release = (error?: Error | boolean) => {
			mine.settle();
			release(error);
		};
		return undefined;
	};
	if (callback) {
		// biome-ignore lint/plugin/clock-seam: 从连接池借连接的真实等待超时，算的是数据库连接的等待时间
		timer = setTimeout(() => {
			if (finish()) callback(new BorrowTimeoutError(), undefined, () => {});
		}, ms);
		if (guard?.signal) {
			onAbort = () => {
				if (finish()) callback(guard.signal?.reason, undefined, () => {});
			};
			guard.signal.addEventListener("abort", onAbort, { once: true });
		}
		let answered = false;
		try {
			connect((error: Error | undefined, client: pg.PoolClient | undefined, done: () => void) => {
				answered = true;
				if (error || !client) {
					ticket?.settle();
					if (finish()) callback(error, client, done);
					return;
				}
				if (!finish()) {
					ticket?.settle();
					done();
					return;
				}
				const refused = claimed(client);
				if (refused) callback(refused, undefined, () => {});
				else callback(undefined, client, ticket ? client.release : done);
			});
		} catch (error) {
			if (answered) throw error;
			ticket?.settle();
			if (finish()) callback(error as Error, undefined, () => {});
		}
		return undefined;
	}
	return new Promise<pg.PoolClient>((resolve, reject) => {
		// biome-ignore lint/plugin/clock-seam: 从连接池借连接的真实等待超时，算的是数据库连接的等待时间
		timer = setTimeout(() => {
			if (finish()) reject(new BorrowTimeoutError());
		}, ms);
		if (guard?.signal) {
			onAbort = () => {
				if (finish()) reject(guard.signal?.reason);
			};
			guard.signal.addEventListener("abort", onAbort, { once: true });
		}
		let attempt: Promise<pg.PoolClient>;
		try {
			attempt = connect() as Promise<pg.PoolClient>;
		} catch (error) {
			ticket?.settle();
			if (finish()) reject(error);
			return;
		}
		attempt.then(
			(client) => {
				if (!finish()) {
					ticket?.settle();
					client.release();
					return;
				}
				const refused = claimed(client);
				if (refused) reject(refused);
				else resolve(client);
			},
			(error: unknown) => {
				ticket?.settle();
				if (finish()) reject(error);
			},
		);
	});
}

/**
 * 记下这次借出，并接管还连接：交给调用方的还连接函数和 `client.release` 都换成同一个只真的还一次的（第二次什么都不做——pg-pool 的
 * `_releaseOnce` 对第二次直接抛错，而事务结束时代替 drizzle 还连接的那一步可能和它撞上）。`handed` 是回调写法给出的还连接函数
 * （已经串上了 ticket）；promise 写法没有它，就用 `client.release`（同样已经串上了 ticket）。返回交给调用方的还连接函数。
 */
function borrow(
	scope: Scope,
	client: pg.PoolClient,
	handed?: (error?: Error | boolean) => void,
): (error?: Error | boolean) => void {
	const inner = handed ?? (client.release.bind(client) as (error?: Error | boolean) => void);
	const record: Borrowed = {
		returned: false,
		release(error) {
			if (record.returned) return;
			record.returned = true;
			scope.borrowed.delete(record);
			inner(error);
		},
	};
	scope.borrowed.add(record);
	// 调用方可能用给它的那个函数还，也可能直接调 `client.release`（drizzle 的 `finally` 就是后者）：两个入口是同一个。
	client.release = record.release;
	return record.release;
}

/**
 * 连接池：`query`、`connect` 要连接时，当前的异步上下文在进行中的事务里就报出来（{@link detected}）。drizzle 认连接池用的是
 * `instanceof pg.Pool`，子类照样当连接池用（开事务时先 `connect` 借一条连接）。
 *
 * 事务借出的连接还要记下来（{@link Scope.tracking}）：drizzle 0.45 的 `transaction()` 在 `begin` 上没有 `finally`，`begin` 失败时
 * 借出去的连接永远不还，连接池一个个少到没有。只记**这次事务**借的：`pool.query` 自己的借阅（`#insideQuery`）和
 * {@link outsideTransaction} 里的独立借阅不算。
 */
export class CheckedPool extends pg.Pool {
	// `query` 自己会调 `connect`：同一次只报一回。
	#insideQuery = false;

	// biome-ignore lint/suspicious/noExplicitAny: pg.Pool 的 query 有十几个重载，这里原样转交，不改参数和返回值
	override query(...args: any[]): any {
		if (inTransaction()) detected("query");
		this.#insideQuery = true;
		try {
			// biome-ignore lint/suspicious/noExplicitAny: 同上
			return (super.query as (...a: any[]) => any)(...args);
		} finally {
			this.#insideQuery = false;
		}
	}

	// biome-ignore lint/suspicious/noExplicitAny: 同上，connect 有回调和 promise 两种写法
	override connect(...args: any[]): any {
		if (!this.#insideQuery && inTransaction()) detected("connect");
		// biome-ignore lint/suspicious/noExplicitAny: 同上
		const connect = (...a: any[]) => (super.connect as (...b: any[]) => any)(...a);
		const scope = borrowScopes.getStore();
		// biome-ignore lint/suspicious/noExplicitAny: 同上，`connect` 的参数原样转发
		const run = (a: any[]) =>
			scope?.active ? limitedConnect(scope.ms, connect, a, scope.guard) : connect(...a);
		const tracking = scopes.getStore();
		const tracked = tracking?.tracking === true && !this.#insideQuery ? tracking : undefined;
		if (tracked === undefined) return run(args);
		if (typeof args[0] === "function") {
			const callback = args[0] as (
				error: unknown,
				client?: pg.PoolClient,
				release?: (error?: Error | boolean) => void,
			) => void;
			const wrapped = (
				error: unknown,
				client?: pg.PoolClient,
				release?: (error?: Error | boolean) => void,
			) => {
				callback(error, client, client ? borrow(tracked, client, release) : release);
			};
			return run([wrapped, ...args.slice(1)]);
		}
		return (run(args) as Promise<pg.PoolClient>).then((client) => {
			// promise 写法（drizzle 开事务）还连接用的是 `client.release`：换掉它，`trackTransactions` 才看得到没还的。
			borrow(tracked, client);
			return client;
		});
	}
}

/**
 * 事务结束（提交、回滚或失败）时还有没还的连接：替它还回连接池。正常结束时 drizzle 在 `finally` 里还过了，这里什么也没有；
 * `begin` 失败时它在 `begin` 之前借的连接不在那个 `finally` 里（`begin` 在 `try` 外面），一直挂到这次事务结束。
 * `begin` 失败时连 rollback 都没发，连接上有没有别的状态不知道：一律带错误还——宁可丢一条可能还健康的连接，也不留一条状态
 * 不明的（带错误还，池子把它关掉，不放回空闲）。
 */
function releaseUnreturned(scope: Scope, failure: unknown): void {
	for (const record of [...scope.borrowed]) {
		record.release(failure instanceof Error ? failure : true);
	}
}

type Transactional = { transaction: (...args: never[]) => Promise<unknown> };

/**
 * 把 db 实例的 `transaction` 换成包一层的：从调用一开始就在 `tracking` 的异步上下文里（这段时间借出的连接记下来，事务结束还没还的
 * 替它还），回调（`work`）执行期间再把 `open` 立起来——「事务回调正在执行」的判定仍然只看它，和以前一样。回调结束（提交或回滚
 * 之前）`open` 就不再是 true。只改这个实例，不改 drizzle 的类；保存点（事务对象的 `transaction`）不受影响。返回同一个实例。
 */
export function trackTransactions<D extends Transactional>(db: D): D {
	const transaction = db.transaction.bind(db) as (
		work: (tx: unknown) => Promise<unknown>,
		config?: unknown,
	) => Promise<unknown>;
	(db as { transaction: unknown }).transaction = (
		work: (tx: unknown) => Promise<unknown>,
		config?: unknown,
	) => {
		const log = process.env[POOL_IN_TRANSACTION_LOG_ENV];
		// 在别人的事务回调里开的事务：新上下文里 `open` 一开始就是 true——此刻外层的回调确实在执行，`begin` 去连接池借连接的
		// 那一步要算「事务里向连接池要连接」（和以前一样报出来）。最外层的事务没有这一层，`begin` 借连接不算。
		const enclosing = scopes.getStore();
		const scope: Scope = {
			tracking: true,
			open: enclosing?.open === true,
			borrowed: new Set(),
			...(log ? { openedAt: deepStack() } : {}),
		};
		if (log && scope.openedAt) {
			appendFileSync(log, `${JSON.stringify({ open: siteOf(scope.openedAt) })}\n`);
		}
		return scopes.run(scope, async () => {
			let failure: unknown;
			try {
				return await transaction(async (tx: unknown) => {
					scope.open = true;
					try {
						return await work(tx);
					} finally {
						scope.open = false;
					}
				}, config);
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				scope.tracking = false;
				releaseUnreturned(scope, failure);
			}
		});
	};
	return db;
}
