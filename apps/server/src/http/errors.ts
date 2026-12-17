import type { FastifyReply } from "fastify";

/** 统一的错误响应：`{ error: { code, message, details? } }`。会放大的输入（契约校验的 issues、触发准入的问题列表）在交给它之前自己截断，见 util/error-limits.ts（#1232）。 */
export function sendError(
	reply: FastifyReply,
	status: number,
	code: string,
	message: string,
	details?: unknown,
): FastifyReply {
	return reply.code(status).send({
		error: { code, message, ...(details !== undefined ? { details } : {}) },
	});
}
