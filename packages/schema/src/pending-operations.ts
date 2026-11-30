import { z } from "zod";
import { Timestamp } from "./http/contract.js";

/**
 * 待批准的操作（#496，ADR 0029「助手会话」，GLOSSARY）：会话令牌越权的写请求，属于可以批准的几种、并且发起人此刻自己有权做时，
 * 控制面不返回 403，而是把请求（方法、路径、请求体）存成一条待批准的操作、返回 202。有权限的人批准之后，控制面以批准人的身份把原请求
 * 重新走一遍同一条路由，结果记在这条操作上；拒绝、会话结束都让它失效。
 */

/**
 * 可以批准的几种（ADR 0029）：改动勾选范围以外的场景（`scenario`）；取消别人的运行（`cancel_run`）；用没勾选的 Agent（`agent`）；
 * 发布正式版本（`publish`）。别的越权请求一律 403，不产生操作。
 */
export const APPROVABLE_KINDS = ["scenario", "cancel_run", "agent", "publish"] as const;
export type ApprovableKind = (typeof APPROVABLE_KINDS)[number];

/** 每种要的范围（批准人和发起人都要有）。 */
export const APPROVABLE_SCOPES = {
	scenario: "edit",
	cancel_run: "run",
	agent: "run",
	publish: "publish",
} as const satisfies Record<ApprovableKind, "edit" | "run" | "publish">;

/** 每种的中文说法（响应的说明、控制台的卡片）。 */
export const APPROVABLE_KIND_LABELS = {
	scenario: "改动勾选范围以外的场景",
	cancel_run: "取消不是这个会话触发的运行",
	agent: "用没勾选的 Agent",
	publish: "发布正式版本",
} as const satisfies Record<ApprovableKind, string>;

/**
 * 状态：只往前走。
 * - `pending`：等人批准；
 * - `executing`：批准了，控制面正在以批准人的身份执行原请求；
 * - `succeeded` / `failed`：执行的结果（`failed` 带原因：原请求过时、批准人此刻没有权限……；控制面在执行时重启的，结果未知，也记 `failed`）；
 * - `rejected`：被人拒绝；
 * - `expired`：会话结束时还没处理；
 * - `void`：批准时发起人已经没有这项权限（被降级、移出、停用），作废。
 */
export const PENDING_OPERATION_STATUSES = [
	"pending",
	"executing",
	"succeeded",
	"failed",
	"rejected",
	"expired",
	"void",
] as const;
export type PendingOperationStatus = (typeof PENDING_OPERATION_STATUSES)[number];

/** 每个会话同时待批准的操作的上限：超过时新的越权请求 409 `pending_operations_full`。 */
export const PENDING_OPERATIONS_PER_SESSION = 20;

/**
 * 摘要的一段：固定文案（`text`，控制面写的），或者成员写的东西（`member`：场景名、节点 ID、字段路径、预设名这类，不是值），
 * 控制台按不可信的文字逐段显示，每段在自己的边界上处理（不先拼成句子）。
 */
export const SummarySegment = z.union([
	z.strictObject({ text: z.string() }),
	z.strictObject({ member: z.string() }),
]);

/**
 * 待批准的操作的请求摘要（#496）：存操作时控制面按接口算好，批准人据此分开两条同一类的操作；请求体本身不返回。三种情况：
 * - `computed`：算出来了，若干行，每行若干段（{@link SummarySegment}）。场景的保存、局部编辑、恢复和保存走同一条路，
 *   对「做完之后会存成的文档」和最新版本算差异，只写改了哪里、是加上去掉还是改，不写任何值（值可能带着 secret，还没经过业务检查）；
 *   按现在的版本做不成时写「按现在的版本这个请求做不成」和原因的种类。
 * - `unavailable`：这类操作该有摘要，但这一次算不出来（`reason` 是种类，不带错误的原文）：控制台要写出来，不能和没有摘要一样藏掉。
 * - `none`：这类操作没有摘要，或者是有摘要之前存下的操作。
 */
export const OperationSummary = z.discriminatedUnion("state", [
	z.strictObject({
		state: z.literal("computed"),
		lines: z.array(z.array(SummarySegment)),
	}),
	z.strictObject({
		state: z.literal("unavailable"),
		/** `calculation_failed`：算的时候出错了（服务端日志里有这条操作的 ID）。 */
		reason: z.enum(["calculation_failed"]),
	}),
	z.strictObject({ state: z.literal("none") }),
]);

/** 一条待批准的操作。请求体不在这里（可能很大、可能是上传的归档）：控制台和命令行看方法、路径和种类。 */
export const PendingOperationView = z.object({
	id: z.uuid(),
	project: z.string(),
	session_id: z.uuid(),
	kind: z.enum(APPROVABLE_KINDS),
	/** 原请求的方法和路径（实际的路径，不是模板）。 */
	method: z.string(),
	path: z.string(),
	/** 为什么越权（访问检查或触发准入当时的说法）。 */
	reason: z.string(),
	/** 这个请求要做什么（{@link OperationSummary}）。 */
	summary: OperationSummary,
	/** 「用没勾选的 Agent」（`agent`）批准后放开的 Agent（按名字排）；其余种类为 null。 */
	agents: z.array(z.string()).nullable(),
	status: z.enum(PENDING_OPERATION_STATUSES),
	/** 发起人（会话的发起人）的显示名。 */
	requested_by: z.string(),
	created_at: Timestamp,
	/** 批准或拒绝的人（显示名）和时间；还没有人处理时为 null。会话结束、作废的没有人。 */
	decided_by: z.string().nullable(),
	decided_at: Timestamp.nullable(),
	/**
	 * 执行的结果：原请求的状态码；没执行的为 null。原请求的响应只在批准的响应里返回一次（{@link PendingOperationDecision}），
	 * 不存：存下的是批准那一刻的打码，之后规则变了也不会再打。要看做成了什么，读原请求作用的资源（场景、预设……）。
	 */
	result: z.object({ status: z.number().int() }).nullable(),
	/** 失败、作废、失效的原因（给人看的一句话）；其余为 null。 */
	outcome: z.string().nullable(),
});
export type PendingOperationView = z.infer<typeof PendingOperationView>;

/**
 * 可能产生待批准操作的接口的 202 响应：操作，以及「等人批准」的说明。会话令牌的请求越权、可以批准时就是它；同一个会话重复提交
 * 完全相同的请求，返回同一条操作。
 */
export const PendingOperationAccepted = z.object({
	pending_operation: PendingOperationView,
	message: z.string(),
});
export type PendingOperationAccepted = z.infer<typeof PendingOperationAccepted>;

/**
 * 批准、拒绝的响应：处理之后的操作；批准的还有原请求这一次的响应（和批准人自己发这个请求得到的一样，按此刻的规则打码），
 * 拒绝的为 null。
 */
export const PendingOperationDecision = z.object({
	pending_operation: PendingOperationView,
	response: z.unknown().nullable(),
});
export type PendingOperationDecision = z.infer<typeof PendingOperationDecision>;

/** 可能产生待批准操作的接口的响应：原来的响应，或者 202 {@link PendingOperationAccepted}。 */
export const orPending = <T extends z.ZodType>(response: T) =>
	z.union([response, PendingOperationAccepted]);

/** `orPending(原来的响应)` 里原来的那个响应（测试和只用人的凭据的调用方按它解析）。 */
export const settledSchema = <T extends z.ZodType>(
	response: z.ZodUnion<readonly [T, typeof PendingOperationAccepted]>,
): T => response.options[0];
export type SummarySegment = z.infer<typeof SummarySegment>;
export type OperationSummary = z.infer<typeof OperationSummary>;
