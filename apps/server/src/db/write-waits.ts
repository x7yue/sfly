// 请求里的写事务遇到别的写没有做完：这一次请求以明确的错误结束。
import { sql } from "drizzle-orm";
import type { Db, Tx } from "./database.js";

/** 请求里的写事务等别的写的默认时间（毫秒）：等不到时这一次请求回 503，没有生效。 */
export const DEFAULT_WRITE_LOCK_TIMEOUT_MS = 5_000;

const configured = new WeakMap<object, number>();

/** 调整某个 db 实例的这一项（其余实例不受影响）；测试里调小。 */
export function configureWriteLockTimeout(db: Db, ms: number): void {
	configured.set(db, ms);
}

/** 写事务的第一条语句：只对这个事务生效，提交或回滚后自动恢复。 */
export async function limitWriteLockWait(db: Db, tx: Tx): Promise<void> {
	const ms = configured.get(db) ?? DEFAULT_WRITE_LOCK_TIMEOUT_MS;
	await tx.execute(sql`select set_config('lock_timeout', ${`${ms}ms`}, true)`);
}
