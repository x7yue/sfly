/** 没有可以安全写进日志的错误码时用的固定类别。 */
export const UNKNOWN_ERROR_CODE = "未知";

/**
 * 错误里可以写进日志的部分：只有系统错误码（大写字母、数字、下划线，最长 32 个字符，如 `EMFILE`），
 * 其它一律是固定类别 {@link UNKNOWN_ERROR_CODE}。不取错误的文字、堆栈和别的字段：它们可能带着请求的内容。
 */
export function safeErrorCode(error: unknown): string {
	let raw: unknown;
	try {
		raw =
			typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	} catch {
		return UNKNOWN_ERROR_CODE;
	}
	return typeof raw === "string" && /^[A-Z0-9_]{1,32}$/.test(raw) ? raw : UNKNOWN_ERROR_CODE;
}
