/**
 * 连接类的错误：数据库连不上、连接被掐断，或者这条连接已经出过错、正在结束时发出的语句。
 *
 * 判据（#1231 起用在任务结果的拒收上，`engine/result-rejection.ts`；#646 起派发也用）：
 * - 带 `code` 的（数据库发来的 SQLSTATE、Node 的网络错误码）：`08` 开头（连接异常）、`57P01`–`57P05`（管理员结束连接、
 *   关闭、崩溃、库被删、空闲超时）、`25P03`/`25P04`（事务里空闲超时、事务超时）、`25006`（只读，主备切换的读写分离期）、
 *   `53` 开头（资源不够，尤其 `53300` 连接数满：第一条连接刚断、要再借一条记失败时正好是它）；
 * - 不带 `code` 的：pg 自己抛的连接错误是普通 `Error`，只有固定的说明文字（`pg/lib/client.js`）。实测（2026-12-14，
 *   pg 8.23.1，真数据库 + 掐断的 TCP 代理）：连接突然断掉、查询执行中连接断了是 `Connection terminated unexpectedly`；
 *   连接已经出过错、再在它上面执行是 `Client has encountered a connection error and is not queryable`；`end()` 之后
 *   执行是 `Client was closed and is not queryable`；正常结束是 `Connection terminated`。
 *   drizzle 把它们包在只有 `cause` 的 `DrizzleQueryError` 里，这一层同样没有 `code`；连不上时的 `AggregateError`
 *   也一样，所以 `cause` 和聚合错误的成员都要往下看。
 *
 * 这些错误意味着「这次操作到底成没成」控制面不知道：`COMMIT` 可能已经在数据库里生效、只是结果没回来。
 * 用它判断的地方都按「结局不明」处理，而不是当成普通的失败重来。
 */
import { isBorrowTimeout, isContention, isStatementTimeout } from "./engine-waits.js";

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

/** 错误本身（这一层，不看 `cause`）是不是连接类的。 */
function isConnectionErrorLayer(error: Error): boolean {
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

/** 这个错误（连同 `cause`、聚合错误的成员）是不是连接类的；数据库繁忙那几种（{@link isBusy}）不算。 */
export function isConnectionError(error: unknown): boolean {
	return walk(error, 0);
}

/** 数据库繁忙（争用、语句超时、借不到连接）：连接本身没问题，重来一次就行，不算「跟数据库断了」。 */
export function isDatabaseBusy(error: unknown): boolean {
	return isContention(error) || isBorrowTimeout(error) || isStatementTimeout(error);
}

function walk(error: unknown, depth: number): boolean {
	if (!(error instanceof Error)) return false;
	if (isConnectionErrorLayer(error)) return true;
	if (depth >= 8) return false;
	if (error instanceof AggregateError) {
		for (const member of error.errors) if (walk(member, depth + 1)) return true;
	}
	return error.cause !== undefined && walk(error.cause, depth + 1);
}
