// 读写数据库时出的错：数据库报的错，或者连不上、连接断了。这类错是临时的、和这次请求的内容无关，调用方照常往上抛（这次请求 500，重试就好），
// 不当成「算不出来」之类和内容有关的结果。

import { DrizzleQueryError } from "drizzle-orm";
import pg from "pg";

/**
 * 是不是数据库报的错（pg 的 DatabaseError，drizzle 会再包一层，原因在 `cause` 里）：带 5 位的 SQLSTATE `code`。
 * 事务里的语句出了这种错，整个事务就中止了，再写什么都会失败。
 */
export function isDatabaseError(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if (/^[0-9A-Z]{5}$/.test(String((e as { code?: unknown }).code ?? ""))) return true;
	}
	return false;
}

/** pg 连接池、连接自己报的错（没有 SQLSTATE）：连接断了、等连接超时。 */
const CONNECTION_MESSAGES = [
	"Connection terminated",
	"timeout exceeded when trying to connect",
	"Client has encountered a connection error",
];

/**
 * 是不是连不上、连接断了：系统的网络错误（`ECONNREFUSED`、`ECONNRESET`、`ETIMEDOUT`……，`code` 以 E 开头），或者 pg 连接池、连接的报错。
 * 和 {@link isDatabaseError} 一样顺着 `cause` 找。
 */
function isConnectionError(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if (/^E[A-Z]+$/.test(String((e as { code?: unknown }).code ?? ""))) return true;
		if (CONNECTION_MESSAGES.some((message) => e instanceof Error && e.message.includes(message))) {
			return true;
		}
	}
	return false;
}

/** 读写数据库时出的错（{@link isDatabaseError} 或 {@link isConnectionError}）。 */
export function isStorageError(error: unknown): boolean {
	return isDatabaseError(error) || isConnectionError(error);
}

/** 数据库回的错误里，不能说明这次提交没有成功的那几类。 */
const OUTCOME_UNKNOWN_CODE = /^(40003|08|57|58)/;

/**
 * 能证明这次 COMMIT 被数据库明确拒绝（事务没有提交）时为真；传输错误、未知错误、不能确定来自 COMMIT 的错误都为假。
 * 判据：错误来自提交这一步，原因是数据库回的普通错误，且不属于 {@link OUTCOME_UNKNOWN_CODE}。
 */
export function isCommitRejected(error: unknown): boolean {
	if (!(error instanceof DrizzleQueryError) || error.query.trim().toLowerCase() !== "commit") {
		return false;
	}
	const reply = error.cause;
	return (
		reply instanceof pg.DatabaseError &&
		reply.severity === "ERROR" &&
		!OUTCOME_UNKNOWN_CODE.test(reply.code ?? "")
	);
}
