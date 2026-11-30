import { z } from "zod";
import {
	PENDING_OPERATION_STATUSES,
	PendingOperationDecision,
	PendingOperationView,
} from "../pending-operations.js";
import { endpoint } from "./contract.js";

/**
 * 待批准的操作的接口（#496，ADR 0029「助手会话」）：挂在会话下（资源类别 `session`），项目归属、「另一个项目读不到」、会话令牌只能
 * 看自己的会话，都和会话一样（一处检查，不另写一套）。所以定位一条操作要会话 ID 和操作 ID：202 的 `pending_operation` 里两个都有
 * （`session_id`、`id`），命令行和自建脚本按它们拼路径。
 * 批准和拒绝是会话的写：只有人能做（登录、个人令牌），会话令牌不能批准自己的操作；处理的人还要有这一种操作要的范围
 * （`APPROVABLE_SCOPES`）。批准之后控制面以批准人的身份执行原请求，执行完才返回。
 *
 * 错误：
 * - 会话不存在、在别的项目里：404 `not_found`；会话令牌访问别的会话：403；
 * - 操作 ID 不是 UUID：400 `invalid_request`；会话里没有这条操作：404 `not_found`；
 * - 批准、拒绝：不是待批准的 409 `operation_not_pending`（`details` 是这条操作）；处理的人没有这一种要的范围 403 `forbidden`；
 *   批准时发起人已经没有这项权限，操作作废 409 `operation_void`（`details` 是这条操作）。
 */

const SessionParams = z.object({ id: z.string() });
const OperationParams = SessionParams.extend({
	/** 待批准的操作的 ID（UUID；格式不对 400 `invalid_request`）。 */
	operation: z.uuid(),
});
const StatusQuery = z.object({
	/** 只列这一种状态的（例如 `pending`）。 */
	status: z.enum(PENDING_OPERATION_STATUSES).optional(),
});
const OperationList = z.object({ operations: z.array(PendingOperationView) });

export const pendingOperationsApi = {
	/** 一个会话的待批准的操作，新的在前。会话令牌只能列自己的会话的。 */
	listSession: endpoint({
		method: "GET",
		path: "/sessions/:id/operations",
		summary: "列出一个会话的待批准的操作（新的在前）",
		effect: "read",
		resource: { kind: "session", target: { params: "id" } },
		client: true,
		key: ["pending-operations", "session"],
		params: SessionParams,
		query: StatusQuery,
		response: OperationList,
	}),
	/** 一个项目里各个会话的待批准的操作，新的在前，最多 200 条。会话令牌只列得到自己的会话的。 */
	listProject: endpoint({
		method: "GET",
		path: "/projects/:project/pending-operations",
		summary: "列出项目里的待批准的操作（新的在前，最多 200 条）",
		effect: "read",
		resource: { kind: "session", target: "collection" },
		client: true,
		key: ["pending-operations", "project"],
		params: z.object({ project: z.string() }),
		query: StatusQuery,
		response: OperationList,
	}),
	/** 一条待批准的操作（命令行等它的结果时查）。 */
	get: endpoint({
		method: "GET",
		path: "/sessions/:id/operations/:operation",
		summary: "读一条待批准的操作：状态、执行的结果",
		effect: "read",
		resource: { kind: "session", target: { params: "id" } },
		client: true,
		key: ["pending-operations", "get"],
		params: OperationParams,
		response: PendingOperationView,
	}),
	/**
	 * 批准并执行：控制面以批准人的身份把原请求重新走一遍同一条路由，执行完返回操作（`status` 是 `succeeded` 或 `failed`，
	 * `result` 是原请求的状态码和响应）。不是待批准的 409 `operation_not_pending`；批准人没有这一种要的范围 403；
	 * 发起人此刻已经没有这项权限时作废，409 `operation_void`。
	 */
	approve: endpoint({
		method: "POST",
		path: "/sessions/:id/operations/:operation/approve",
		summary: "批准一条待批准的操作：控制面以批准人的身份执行原请求",
		effect: "write",
		resource: { kind: "session", target: { params: "id" } },
		client: true,
		key: ["pending-operations", "approve"],
		params: OperationParams,
		response: PendingOperationDecision,
	}),
	/** 拒绝：不执行。不是待批准的 409 `operation_not_pending`；处理的人没有这一种要的范围 403。 */
	reject: endpoint({
		method: "POST",
		path: "/sessions/:id/operations/:operation/reject",
		summary: "拒绝一条待批准的操作，不执行",
		effect: "write",
		resource: { kind: "session", target: { params: "id" } },
		client: true,
		key: ["pending-operations", "reject"],
		params: OperationParams,
		response: PendingOperationDecision,
	}),
};
