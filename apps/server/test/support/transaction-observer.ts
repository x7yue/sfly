import { PgDatabase } from "drizzle-orm/pg-core";

/**
 * 每开一个事务就调用一次 `observe`（在调用方的异步上下文里）。要在控制面或数据库打开之前装：db 实例打开时才取这个方法。
 * 返回恢复原样的函数。
 */
export function observeTransactions(observe: () => void): () => void {
	const target = PgDatabase.prototype as { transaction: (...args: unknown[]) => unknown };
	const original = target.transaction;
	target.transaction = function (this: unknown, ...args: unknown[]) {
		observe();
		return original.apply(this, args);
	};
	return () => {
		target.transaction = original;
	};
}
