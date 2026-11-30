// 待批准的操作的接口（#496）：契约在 packages/schema/src/http/pending-operations.ts。挂在会话下（资源类别 `session`）：项目归属、
// 会话令牌只能读自己的会话、批准和拒绝只有人能做，都由访问检查管；处理的人要有这一种操作要的范围，在服务里查。
import { pendingOperationsApi } from "@sfly/schema";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Access } from "../auth/access-guard.js";
import {
	DecisionRefused,
	type PendingOperations,
} from "../pending-operations/pending-operations.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

function accessOf(request: FastifyRequest): Access & { project: NonNullable<Access["project"]> } {
	const access = request.access;
	if (access?.project == null)
		throw new Error("待批准的操作的接口没有拿到项目（访问检查应该已经拒绝）");
	return access as Access & { project: NonNullable<Access["project"]> };
}

const refused = (reply: FastifyReply, error: unknown) => {
	if (error instanceof DecisionRefused) {
		return sendError(reply, error.status, error.code, error.message, error.view);
	}
	throw error;
};

export function registerPendingOperationRoutes(
	app: Parameters<typeof contractRoute>[0],
	{ operations }: { operations: PendingOperations },
): void {
	contractRoute(app, pendingOperationsApi.listSession, async ({ params, query }) => ({
		operations: await operations.listSession(params.id, query.status),
	}));

	contractRoute(app, pendingOperationsApi.listProject, async ({ query }, _reply, raw) => {
		const access = accessOf(raw);
		// 会话令牌只看得到自己的会话的（和按会话定位的接口一样，访问检查对集合接口不查是哪个会话，这里收窄）。
		const onlySession =
			access.credential === "session" ? (access.sessionId ?? undefined) : undefined;
		return {
			operations: await operations.listProject(access.project, query.status, onlySession),
		};
	});

	contractRoute(app, pendingOperationsApi.get, async ({ params }, reply) => {
		const view = await operations.get(params.id, params.operation);
		return view ?? sendError(reply, 404, "not_found", "没有这条待批准的操作");
	});

	contractRoute(app, pendingOperationsApi.approve, async ({ params }, reply, raw) => {
		try {
			return await operations.approve(params.id, params.operation, accessOf(raw));
		} catch (error) {
			return refused(reply, error);
		}
	});

	contractRoute(app, pendingOperationsApi.reject, async ({ params }, reply, raw) => {
		try {
			return await operations.reject(params.id, params.operation, accessOf(raw));
		} catch (error) {
			return refused(reply, error);
		}
	});
}
