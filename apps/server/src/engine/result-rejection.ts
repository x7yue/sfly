/**
 * 保存一条任务结果失败时，判断这次失败是不是暂时的（#1231）：重发同一条结果有没有意义。
 *
 * 暂时的一律不带 Nack：控制面结束这条流，Agent 重连后照常重发，重发的次数由 Agent 自己的上限
 * （`agent/src/ledger.rs` 的 `MAX_RESULT_SENDS`）兜住，到上限后丢弃并记日志。永久的才回 Nack
 * （`nack.ts`）：结果是数据库明确拒绝的，或者每次都失败的同一条语句，再发一次也不会被接受。
 *
 * 这里的判据只看错误码，不看说明文字：
 * - 数据库暂时连不上、连接断掉（`08` 开头、`57P01`–`57P05`、`25P03`/`25P04`，以及 Node 的连接错误
 *   `ECONNREFUSED` 等）：暂时；
 * - 争用（`55P03`、`40P01`、`40001`）和借不到连接：暂时；
 * - 语句没有执行完（`57014`）：暂时——这次没跑完不等于这条结果不合规，重发可能就过了；
 * - 其它一律永久：约束、数据类型、触发器拒绝写入这些每次都会失败，未知的错误码也按永久处理——这与
 *   #207 的立场一致（写不进数据库就这次尝试按 node_error 结束），而且把未知判成永久最多是多回一条 Nack，
 *   把永久误判成暂时则会让 Agent 白白重发到上限。
 */
import { isBorrowTimeout, isContention, isStatementTimeout } from "../db/engine-waits.js";

/** 一条任务结果被拒收的性质。 */
export type ResultRejection = "permanent" | "transient";

/** 连接类的 SQLSTATE：数据库连不上、连接被掐断，或者连接正在结束时发出的语句。 */
const CONNECTION_SQLSTATES: ReadonlySet<string> = new Set([
	"57P01",
	"57P02",
	"57P03",
	"57P04",
	"57P05",
	"25P03",
	"25P04",
]);

/** 连接类的 Node 错误码（pg 连不上数据库时抛出的）。 */
const CONNECTION_SYSTEM_CODES: ReadonlySet<string> = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ECONNABORTED",
	"EPIPE",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"ENOTFOUND",
]);

/** 一次保存任务结果的失败是不是暂时的（见文件开头）。 */
export function classifyResultError(error: unknown): ResultRejection {
	return isTransient(error, 0) ? "transient" : "permanent";
}

function isTransient(error: unknown, depth: number): boolean {
	if (isContention(error) || isBorrowTimeout(error) || isStatementTimeout(error)) return true;
	// 聚合的错误（连不上时 pg 抛的 `AggregateError`）：每个成员都要看；只看 `cause` 会漏掉。
	if (depth < 8) {
		if (error instanceof AggregateError) {
			for (const member of error.errors) if (isTransient(member, depth + 1)) return true;
		}
		if (error instanceof Error && error.cause !== undefined) {
			return isTransient(error.cause, depth + 1);
		}
	}
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const code = (e as { code?: unknown }).code;
		if (typeof code !== "string") continue;
		if (CONNECTION_SQLSTATES.has(code) || CONNECTION_SYSTEM_CODES.has(code)) return true;
		if (code.startsWith("08")) return true;
	}
	return false;
}
