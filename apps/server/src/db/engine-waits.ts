// 引擎和 Agent 登记里的数据库调用都经这里。
import { sql } from "drizzle-orm";
import type { Db, Tx } from "./database.js";
import { isBorrowTimeout, withBorrowLimit } from "./transaction-context.js";

export { BorrowTimeoutError, isBorrowTimeout } from "./transaction-context.js";

export const ENGINE_LOCK_TIMEOUT_MS = 2_000;
export const ENGINE_STATEMENT_TIMEOUT_MS = 30_000;
export const ENGINE_BORROW_TIMEOUT_MS = 2_000;

/** 握手时数据库繁忙：固定的一句，不带数据库的文字。 */
export const HANDSHAKE_BUSY_MESSAGE = "控制面暂时繁忙，请稍后重试";
/** 这一次请求没有做完：没有生效。 */
export const REQUEST_NOT_COMPLETED_MESSAGE = "这一次请求没有在时限内完成，没有生效";

export interface EngineWaits {
	lockTimeoutMs: number;
	statementTimeoutMs: number;
	borrowTimeoutMs: number;
}

const DEFAULT_ENGINE_WAITS: EngineWaits = {
	lockTimeoutMs: ENGINE_LOCK_TIMEOUT_MS,
	statementTimeoutMs: ENGINE_STATEMENT_TIMEOUT_MS,
	borrowTimeoutMs: ENGINE_BORROW_TIMEOUT_MS,
};

const configured = new WeakMap<object, EngineWaits>();

/** 测试用：调整某个 db 实例的这几项（其余实例不受影响）。不给就用默认值。 */
export function configureEngineWaits(db: Db, waits: Partial<EngineWaits>): void {
	configured.set(db, { ...DEFAULT_ENGINE_WAITS, ...waits });
}

/** 事务的第一条语句：只对这个事务生效，提交或回滚后自动恢复。 */
export async function limitEngineWaits(tx: Tx, waits: EngineWaits): Promise<void> {
	await tx.execute(
		sql`select set_config('lock_timeout', ${`${waits.lockTimeoutMs}ms`}, true), set_config('statement_timeout', ${`${waits.statementTimeoutMs}ms`}, true)`,
	);
}

/** 引擎和 Agent 登记里的数据库调用都经这里；回调收到的就是同一个事务对象。 */
export function engineTransaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
	const waits = configured.get(db) ?? DEFAULT_ENGINE_WAITS;
	return withBorrowLimit(waits.borrowTimeoutMs, () =>
		db.transaction(async (tx) => {
			await limitEngineWaits(tx, waits);
			return work(tx);
		}),
	);
}

/** 沿着 `cause` 找数据库错误码。 */
function hasCode(error: unknown, codes: ReadonlySet<string>): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === "string" && codes.has(code)) return true;
	}
	return false;
}

const CONTENTION_CODES: ReadonlySet<string> = new Set(["55P03", "40P01", "40001"]);
const STATEMENT_TIMEOUT_CODES: ReadonlySet<string> = new Set(["57014"]);

/** 争用类。 */
export function isContention(error: unknown): boolean {
	return hasCode(error, CONTENTION_CODES);
}

/** 语句没有执行完。 */
export function isStatementTimeout(error: unknown): boolean {
	return hasCode(error, STATEMENT_TIMEOUT_CODES);
}

/** 繁忙类。 */
export function isBusy(error: unknown): boolean {
	return isContention(error) || isStatementTimeout(error) || isBorrowTimeout(error);
}
