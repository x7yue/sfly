/** 没有可以安全写进日志的错误码时用的固定类别。 */
const UNKNOWN_ERROR_CODE = "未知";

/** 沿 `cause` 最多看的层数（包括错误本身）。 */
const MAX_CAUSE_DEPTH = 4;

/**
 * 错误里可以写进日志的部分：只有系统错误码（大写字母、数字、下划线，最长 32 个字符，如 `EMFILE`），
 * 其它一律是固定类别 {@link UNKNOWN_ERROR_CODE}。连接库包过的取里面的。
 * 不取错误的文字、堆栈和别的字段：它们可能带着请求的内容。
 */
export function safeErrorCode(error: unknown): string {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
		if (typeof current !== "object" || current === null) break;
		let raw: unknown;
		let next: unknown;
		try {
			raw = (current as { code?: unknown }).code;
			next = (current as { cause?: unknown }).cause;
		} catch {
			return UNKNOWN_ERROR_CODE;
		}
		if (typeof raw === "string" && /^[A-Z0-9_]{1,32}$/.test(raw)) return raw;
		current = next;
	}
	return UNKNOWN_ERROR_CODE;
}
