/** 没有可以安全写进日志的错误码时用的固定类别。 */
const UNKNOWN_ERROR_CODE = "未知";

const MAX_CAUSE_DEPTH = 4;

/** 返回可写入日志的错误类别。 */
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
