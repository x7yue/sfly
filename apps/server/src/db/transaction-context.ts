import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { NodePgSession } from "drizzle-orm/node-postgres";
import pg from "pg";
import { writeStderrLine } from "../util/output.js";

/**
 * 事务上下文的探测（#455 第 1 项第 1 步，docs/ARCHITECTURE.md §6.10「事务进行中向连接池要连接」）：事务回调正在执行时，同一个异步上下文
 * 里有人向连接池要连接（`pool.query`，或者为另开一个事务 `pool.connect`），就是「事务里用了连接池」——今天的规定是事务里只用事务对象
 * （CODING_STANDARDS.md「数据库」），直接写在事务回调里的由 lint 拦，经过一层函数调用、在闭包里拿着连接池的拦不住（#380）。
 * 这里在开事务和连接池两处各包一层，不改任何调用处：
 * - 开事务（drizzle 的 `NodePgSession.transaction`，顶层的事务；保存点不经这里）：回调在一个标着「事务进行中」的异步上下文里执行，
 *   回调结束（提交或回滚之前）就不再算进行中；
 * - 连接池（`pg.Pool` 的 `query`、`connect`）：要连接时看当前的异步上下文是不是在进行中的事务里，是就报出来，带着调用位置。
 *
 * 报出来之后怎么办由运行方式定（{@link POOL_IN_TRANSACTION_ENV}）：测试里抛 {@link PoolInTransactionError}（这次要连接失败），
 * 生产里保持今天的行为（照常给连接），交给 {@link onPoolInTransaction} 登记的处理记一条错误日志。这一步只探测、出清单，
 * 不决定每一处该并进事务还是有意独立。
 *
 * 测试里有一份已知、待第 2 步逐处决定的清单（{@link POOL_IN_TRANSACTION_KNOWN_ENV}，写在 vitest.config.ts）：调用位置和事务开在哪
 * 两样都对上的才不抛，照样报出来（交给登记的处理，并在标准错误打一行）；同一个调用位置、事务开在别处（换了调用路径）照样抛。
 */

/** 运行方式：`throw` 抛错（测试，vitest.config.ts 设的）；没有设置时照常给连接、报出来记日志（生产）。 */
export const POOL_IN_TRANSACTION_ENV = "SFLY_POOL_IN_TRANSACTION";
/** 设了这个文件路径时，每报出一处就往里追加一行 JSON（调用位置和调用栈）：跑全量测试出清单用。 */
export const POOL_IN_TRANSACTION_LOG_ENV = "SFLY_POOL_IN_TRANSACTION_LOG";
/**
 * 测试里已知、待 #455 第 2 步决定的位置：JSON 数组，每项 `{ site, transaction }`，按 {@link PoolInTransaction.site} 和
 * {@link PoolInTransaction.transaction} 原样比较（含行号、列号），两样都相等才算。只在抛错的运行方式下看。
 */
export const POOL_IN_TRANSACTION_KNOWN_ENV = "SFLY_POOL_IN_TRANSACTION_KNOWN";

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
	/**
	 * 这个事务是在哪里开的：开事务那一刻的调用位置（取法同 {@link site}，在事务回调开始执行时取，所以也是异步调用栈）。
	 * 只在测试（抛错的运行方式）和出清单时记，生产里不取调用栈，这里是 undefined。
	 */
	transaction?: string;
	/** 在已知清单（{@link POOL_IN_TRANSACTION_KNOWN_ENV}）里：这次没有抛错，只报出来。 */
	known?: true;
}

export class PoolInTransactionError extends Error {
	constructor(readonly event: PoolInTransaction) {
		super(
			`事务进行中向连接池要连接（${event.kind}，${event.site}，事务开在 ${event.transaction ?? "（没有记）"}）：事务里只用事务对象，事务里调用的函数要么用事务（显式传 tx），` +
				"要么经 outsideTransaction 写明有意独立（#455，CODING_STANDARDS.md「数据库」）",
		);
		this.name = "PoolInTransactionError";
	}
}

/** 事务回调正在执行的异步上下文；`open` 在回调结束时变成 false（回调里遗留的异步工作之后再要连接不算）。 */
interface Scope {
	open: boolean;
	/** 开这个事务的调用栈：只在测试（抛错）和出清单（设了 {@link POOL_IN_TRANSACTION_LOG_ENV}）时记，看报出来的一处是在谁开的事务里。 */
	openedAt?: string;
}

const scopes = new AsyncLocalStorage<Scope>();

const handlers = new Set<(event: PoolInTransaction) => void>();

/** 登记处理：生产里每一处都交给它（记错误日志）；测试里只有已知清单里、没抛错的交给它。返回注销的函数。 */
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

const throwing = () => process.env[POOL_IN_TRANSACTION_ENV] === "throw";

/** 在不在已知清单里：调用位置和事务开在哪都原样相等。清单写错（不是 JSON 数组）时抛出，不当成空清单。 */
function isKnown(site: string, transaction: string | undefined): boolean {
	const raw = process.env[POOL_IN_TRANSACTION_KNOWN_ENV];
	if (!raw) return false;
	const known: unknown = JSON.parse(raw);
	if (!Array.isArray(known))
		throw new Error(`${POOL_IN_TRANSACTION_KNOWN_ENV} 要是 JSON 数组：${raw}`);
	return known.some(
		(entry: { site?: unknown; transaction?: unknown }) =>
			entry.site === site && entry.transaction === transaction,
	);
}

/** 报出一处：测试里抛错（已知清单里的只报出来）；生产里交给登记的处理。设了清单文件时追加一行。 */
function detected(kind: PoolInTransaction["kind"]): void {
	const stack = deepStack();
	const openedAt = scopes.getStore()?.openedAt;
	const site = siteOf(stack);
	const transaction = openedAt ? siteOf(openedAt) : undefined;
	const known = throwing() && isKnown(site, transaction);
	const event: PoolInTransaction = {
		kind,
		site,
		stack,
		...(transaction ? { transaction } : {}),
		...(known ? { known: true as const } : {}),
	};
	const log = process.env[POOL_IN_TRANSACTION_LOG_ENV];
	if (log) {
		const record = openedAt ? { ...event, transactionStack: openedAt } : event;
		appendFileSync(log, `${JSON.stringify(record)}\n`);
	}
	if (throwing() && !known) throw new PoolInTransactionError(event);
	if (known) {
		writeStderrLine(
			`事务进行中向连接池要连接（已知清单里的，待 #455 第 2 步决定）：${kind}，${site}，事务开在 ${transaction}`,
		);
	}
	for (const handler of handlers) handler(event);
}

const INSTALLED = Symbol.for("sfly.transactionContext");

type Patched = { [INSTALLED]?: true };

/** 在开事务和连接池两处各包一层（只包一次）。 */
function install(): void {
	const session = NodePgSession.prototype as unknown as Patched & {
		transaction(work: (tx: unknown) => Promise<unknown>, config?: unknown): Promise<unknown>;
	};
	if (session[INSTALLED]) return;
	session[INSTALLED] = true;
	const transaction = session.transaction;
	session.transaction = function (work, config) {
		return transaction.call(
			this,
			async (tx: unknown) => {
				const scope: Scope = {
					open: true,
					...(throwing() || process.env[POOL_IN_TRANSACTION_LOG_ENV]
						? { openedAt: deepStack() }
						: {}),
				};
				try {
					return await scopes.run(scope, () => work(tx));
				} finally {
					scope.open = false;
				}
			},
			config,
		);
	};

	const pool = pg.Pool.prototype as unknown as Patched & {
		query(...args: unknown[]): unknown;
		connect(...args: unknown[]): unknown;
	};
	const query = pool.query;
	const connect = pool.connect;
	// `pool.query` 自己会调 `connect`：同一次只报一回。
	let insideQuery = false;
	pool.query = function (...args: unknown[]) {
		if (inTransaction()) detected("query");
		insideQuery = true;
		try {
			return query.apply(this, args);
		} finally {
			insideQuery = false;
		}
	};
	pool.connect = function (...args: unknown[]) {
		if (!insideQuery && inTransaction()) detected("connect");
		return connect.apply(this, args);
	};
}

install();
