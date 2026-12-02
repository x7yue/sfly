import type { SessionErrorCode } from "@sfly/schema";

// 会话的写接口回给路由的结果：成功，或者没有成功的原因（会话服务和就绪状态共用，./session-service.ts、./assistant-readiness.ts）。

/** 请求没有成功的原因：状态码、错误码（`SessionErrorCode`）和给人看的一句话。 */
interface Rejection {
	status: 409 | 503;
	code: SessionErrorCode;
	message: string;
}

export type Outcome<T> = { ok: true; value: T } | ({ ok: false } & Rejection);

export const rejected = (
	status: 409 | 503,
	code: SessionErrorCode,
	message: string,
): Outcome<never> => ({
	ok: false,
	status,
	code,
	message,
});
