// 读写数据库时出的错：数据库报的错，或者连不上、连接断了。这类错是临时的、和这次请求的内容无关，调用方照常往上抛（这次请求 500，重试就好），
// 不当成「算不出来」之类和内容有关的结果。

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

/** 数据库明确回了错误、事务一定没有提交时为真；结果不明时为假。 */
export function isRolledBackError(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const code = String((e as { code?: unknown }).code ?? "");
		if (/^[0-9A-Z]{5}$/.test(code)) return !/^(08|57|58)/.test(code);
	}
	return false;
}
