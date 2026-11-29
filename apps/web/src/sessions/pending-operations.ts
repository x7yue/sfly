import {
	APPROVABLE_SCOPES,
	type ApprovableKind,
	type PendingOperationStatus,
	type PendingOperationView,
	SCOPE_LABELS,
	type Scope,
} from "@sfly/schema";
import type { StatusKind } from "#/components/status";
import { SESSION } from "#/lib/copy";

/**
 * 会话页的待批准的操作（#496）：卡片要的几件事都在这里算，组件只管画（`PendingOperations.tsx`）。
 * 数据是 `GET /sessions/:id/operations` 的清单（请求体不在里面）；什么时候重新读由会话的 `operation` 事件定（`use-session-timeline.ts`）。
 */

/** 每种状态的样子：状态形状（`STATUS` 的种类）和一句话。只有待批准的要人处理，用提醒的形状。 */
export const OPERATION_STATUS: Record<PendingOperationStatus, { kind: StatusKind; text: string }> =
	{
		pending: { kind: "warn", text: SESSION.operations.status.pending },
		executing: { kind: "running", text: SESSION.operations.status.executing },
		succeeded: { kind: "ok", text: SESSION.operations.status.succeeded },
		failed: { kind: "failed", text: SESSION.operations.status.failed },
		rejected: { kind: "stopped", text: SESSION.operations.status.rejected },
		expired: { kind: "cancelled", text: SESSION.operations.status.expired },
		void: { kind: "skipped", text: SESSION.operations.status.void },
	};

/**
 * 时间线上那一行的状态：时间线是经过，不是现状。新建的那一行写「等人批准」、用中性的形状：这条操作之后可能已经处理过了，
 * 时间线上的旧行不该还像右栏的卡片那样喊人处理。其余和卡片一样。
 */
export const OPERATION_RECORD_STATUS: Record<
	PendingOperationStatus,
	{ kind: StatusKind; text: string }
> = {
	...OPERATION_STATUS,
	pending: { kind: "pending", text: SESSION.operations.recordPending },
};

/**
 * 批准、拒绝要的范围：这一种操作要的（`APPROVABLE_SCOPES`），加上写会话要的「编辑」（批准、拒绝是会话的写，控制面的范围表里
 * 会话的写要「编辑」，`apps/server/src/auth/scopes.ts`）。现在的几种角色里有「运行」「发布」的都有「编辑」，写上是为了不漏。
 */
export function requiredScopes(kind: ApprovableKind): Scope[] {
	const own = APPROVABLE_SCOPES[kind];
	return own === "edit" ? ["edit"] : [own, "edit"];
}

/**
 * 当前用户处理这一种操作还缺哪些范围；`scopes` 为 null 是不知道（会话不在默认项目里：`CurrentUser.scopes` 只是默认项目里的范围），
 * 不知道时不拦，由服务端判断（没有范围是 403，原因写在卡片上）。
 */
export function missingScopes(kind: ApprovableKind, scopes: readonly Scope[] | null): Scope[] {
	if (scopes === null) return [];
	return requiredScopes(kind).filter((scope) => !scopes.includes(scope));
}

/** 能不能批准、拒绝：只有待批准的、并且当前用户不缺范围时能；不能时 `reason` 写为什么（待批准却缺范围时）。 */
export function decisionState(
	operation: Pick<PendingOperationView, "kind" | "status">,
	scopes: readonly Scope[] | null,
):
	| { show: false }
	| { show: true; enabled: true }
	| { show: true; enabled: false; reason: string } {
	if (operation.status !== "pending") return { show: false };
	const missing = missingScopes(operation.kind, scopes);
	if (missing.length === 0) return { show: true, enabled: true };
	return {
		show: true,
		enabled: false,
		reason: SESSION.operations.noScope(missing.map((scope) => SCOPE_LABELS[scope])),
	};
}

/**
 * 处理过的操作下面那一行：谁处理的、批准还是拒绝。会话结束时失效的、作废的没有处理的人（`decided_by` 为 null），只有原因
 * （`outcome`）。名字是别人写的，组件里拆开显示。
 */
export function decider(
	operation: Pick<PendingOperationView, "status" | "decided_by">,
): { by: string; verb: string } | null {
	const by = operation.decided_by;
	if (by === null) return null;
	switch (operation.status) {
		case "executing":
		case "succeeded":
		case "failed":
			return { by, verb: SESSION.operations.approvedBy };
		case "rejected":
			return { by, verb: SESSION.operations.rejectedBy };
		default:
			return null;
	}
}

/**
 * 原请求的路径里能链到页面的那一段：`/orchestrations/<场景 ID>…` 链到场景页，`/runs/<运行 ID>…` 链到运行监控。
 * 路径是会话令牌发的请求的实际路径，助手决定得了，所以只认标准的 UUID（别的照原样当文字）。认不出时为 null。
 */
export function pathTarget(
	path: string,
): { kind: "scenario" | "run"; id: string; before: string; after: string } | null {
	const match =
		/^(\/(orchestrations|runs)\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\/|\?|$)/i.exec(
			path,
		);
	if (match === null) return null;
	const [whole, before, collection, id] = match as unknown as [string, string, string, string];
	return {
		kind: collection === "runs" ? "run" : "scenario",
		id,
		before,
		after: path.slice(whole.length),
	};
}

/** 卡片的顺序：待批准的在前（要人处理），其余按新建的时间，新的在前（清单本来就是新的在前，同一时间的保持原来的先后）。 */
export function orderOperations(list: readonly PendingOperationView[]): PendingOperationView[] {
	return [...list].sort((a, b) => {
		const pa = a.status === "pending" ? 0 : 1;
		const pb = b.status === "pending" ? 0 : 1;
		if (pa !== pb) return pa - pb;
		return b.created_at.localeCompare(a.created_at);
	});
}
