/**
 * 保存一条任务结果失败时，判断这次失败是不是暂时的（#1231）：重发同一条结果有没有意义。
 *
 * 暂时的一律不带 Nack：控制面结束这条流，Agent 重连后照常重发，重发的次数由 Agent 自己的上限
 * （`agent/src/ledger.rs` 的 `MAX_RESULT_SENDS`）兜住，到上限后丢弃并记日志。永久的才回 Nack
 * （`nack.ts`）：结果是数据库明确拒绝的，或者每次都失败的同一条语句，再发一次也不会被接受。
 *
 * 判据按错误本身分两类（#1231 审阅：只看 `code` 会把整类真实的暂时性错误判成永久）：
 *
 * 1. **带 `code` 的**（数据库发来的 SQLSTATE、Node 的网络错误）：
 *    - `08` 开头（连接异常）、`57P01`–`57P05`（管理员结束连接、关闭、崩溃、库被删、空闲超时）、
 *      `25P03`/`25P04`（事务里空闲超时、事务超时）、`25006`（只读，主备切换的读写分离期）：暂时；
 *    - `53` 开头（资源不够：`53100` 磁盘满、`53200` 内存、`53300` 连接数满）：暂时——数据库缓过来
 *      之后同样的写入就能过，尤其 `53300` 正好会出现在「第一条连接刚断、要再借一条连接记失败」那一步；
 *    - 争用（`55P03`、`40P01`、`40001`）和借不到连接：暂时；
 *    - 语句没有执行完（`57014`）：暂时——这次没跑完不等于这条结果不合规，重发可能就过了；
 *    - Node 的网络错误（`ECONNREFUSED` 等）：暂时。
 * 2. **不带 `code` 的**：pg 自己抛的连接错误是普通 `Error`，只有固定的说明文字（`pg/lib/client.js`）。
 *    实测（2026-12-14，pg 8.23.1，真数据库 + 掐断的 TCP 代理）：
 *    - 连接突然断掉、查询执行中连接断了：`Connection terminated unexpectedly`；
 *    - 连接已经出过错，再在它上面执行：`Client has encountered a connection error and is not queryable`；
 *    - `end()` 之后执行：`Client was closed and is not queryable`；
 *    - 正常结束：`Connection terminated`。
 *    数据库重启、主备切换、网络中断期间，保存结果失败的就是这些形状（drizzle 把它们包在只有 `cause`
 *    的 `DrizzleQueryError` 里，同样没有 `code`）。都算暂时。
 *
 * 其它一律永久：约束、数据类型、触发器拒绝写入这些每次都会失败，未知的错误码也按永久处理——这与 #207
 * 的立场一致（写不进数据库就这次尝试按 node_error 结束）。前提是暂时性错误都已经在前两类里认出来；
 * 把永久误判成暂时会让 Agent 白白重发到上限，把暂时误判成永久则会丢掉一条有效的结果（默认
 * `retries = 0`，不会重跑），后者更糟。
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
	"25006",
]);

/** 连接类的 SQLSTATE 前缀：`08` 连接异常、`53` 资源不够（磁盘、内存、连接数）。 */
const CONNECTION_SQLSTATE_PREFIXES: readonly string[] = ["08", "53"];

/** 连接类的 Node 错误码（pg 连不上数据库、网络断掉时抛出的）。 */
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

/** pg 自己抛的连接错误（普通 `Error`，没有 `code`，说明文字是 pg 源码里的固定字符串，见文件开头）。 */
const CONNECTION_MESSAGES: ReadonlySet<string> = new Set([
	"Connection terminated",
	"Connection terminated unexpectedly",
	"Client has encountered a connection error and is not queryable",
	"Client was closed and is not queryable",
]);

/** 一次保存任务结果的失败是不是暂时的（见文件开头）。 */
export function classifyResultError(error: unknown): ResultRejection {
	return isTransient(error, 0) ? "transient" : "permanent";
}

function isTransient(error: unknown, depth: number): boolean {
	if (isContention(error) || isBorrowTimeout(error) || isStatementTimeout(error)) return true;
	if (!(error instanceof Error)) return false;
	if (isTransientConnectionError(error)) return true;
	if (depth >= 8) return false;
	// 聚合的错误（连不上时 pg 抛的 `AggregateError`）：每个成员都要看；只看 `cause` 会漏掉。
	if (error instanceof AggregateError) {
		for (const member of error.errors) if (isTransient(member, depth + 1)) return true;
	}
	return error.cause !== undefined && isTransient(error.cause, depth + 1);
}

/** 这一层错误本身是不是连接类的：先看 `code`，没有 `code` 再看 pg 的固定说明文字。 */
function isTransientConnectionError(error: Error): boolean {
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string") {
		return (
			CONNECTION_SQLSTATES.has(code) ||
			CONNECTION_SYSTEM_CODES.has(code) ||
			CONNECTION_SQLSTATE_PREFIXES.some((prefix) => code.startsWith(prefix))
		);
	}
	return CONNECTION_MESSAGES.has(error.message);
}
