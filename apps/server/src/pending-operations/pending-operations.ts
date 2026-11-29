// 待批准的操作（#496，ADR 0029「助手会话」）：会话令牌越权、可以批准的写请求存成一条（`submit`，契约路由在访问检查说「可以批准」时调），
// 人批准之后控制面以批准人的身份把原请求在进程内重新走一遍同一条路由（Fastify 的 `inject`，带一张只能在进程内造出的批准执行票据，
// 见 `AccessGuard.issueApproval`），结果记在这条操作上。状态只往前走，每次转移都是带「前一个状态」条件的更新。
import { createHash, randomUUID } from "node:crypto";
import {
	APPROVABLE_KIND_LABELS,
	APPROVABLE_SCOPES,
	type ApprovableKind,
	PENDING_OPERATIONS_PER_SESSION,
	type PendingOperationAccepted,
	type PendingOperationStatus,
	type PendingOperationView,
	SCOPE_LABELS,
} from "@sfly/schema";
import { and, count, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Access, AccessGuard } from "../auth/access-guard.js";
import { userScopes } from "../auth/scopes.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { pendingOperations, projectMembers, sessions, users } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import type { SessionStore } from "../sessions/session-store.js";
import { sessionTokenName } from "../sessions/session-tokens.js";

/** 批准执行的票据放在这个请求头里（只在进程内的重放上有；外面带来的认不出，见 `AccessGuard`）。 */
export const APPROVAL_HEADER = "x-sfly-approval";

/** 202 的说明。 */
const ACCEPTED_MESSAGE =
	"这个请求超出了会话的权限，已经存成待批准的操作，等有权限的人批准；批准后由控制面执行，结果记在这条操作上";

type Row = typeof pendingOperations.$inferSelect;

/** 存操作时的错误：会话已经结束、待批准的太多了。 */
export class PendingOperationRefused extends Error {
	constructor(
		readonly status: 409,
		readonly code: "pending_operations_full" | "session_ended",
		message: string,
	) {
		super(message);
	}
}

/** 批准、拒绝时的错误：找不到、已经处理过、批准人没有权限、发起人已经没有权限（作废）。 */
export class DecisionRefused extends Error {
	constructor(
		readonly status: 403 | 404 | 409,
		readonly code: "not_found" | "operation_not_pending" | "forbidden" | "operation_void",
		message: string,
		readonly view?: PendingOperationView,
	) {
		super(message);
	}
}

/** 一个越权的请求：哪一种、为什么、原样的请求（方法、实际路径、接口的路径模板和路径参数、JSON 请求体）。 */
export interface SubmittedRequest {
	kind: ApprovableKind;
	reason: string;
	method: string;
	path: string;
	route: string;
	params: Record<string, string>;
	body: unknown;
}

/** 规范化的 JSON（对象的键排序）：同一个请求得到同一个哈希。 */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
		);
	}
	return value;
}

/** 方法、路径和请求体的哈希：认出重复提交的请求，执行前再核对一次存下的请求没有变。 */
export function requestHash(method: string, path: string, body: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify([method, path, canonical(body ?? null)]))
		.digest("hex");
}

export class PendingOperations {
	#app: FastifyInstance | undefined;

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			sessions: SessionStore;
			guard: AccessGuard;
		},
	) {}

	/** 重放原请求用的应用（路由都注册好之后调用）。 */
	attach(app: FastifyInstance): void {
		this.#app = app;
	}

	/**
	 * 控制面启动时：上次在执行中途退出、留在 `executing` 的操作记成失败，结果未知（不自动重做：原请求不一定能做两次）。
	 * 返回改了几条。
	 */
	async recover(): Promise<number> {
		const rows = await this.deps.db
			.update(pendingOperations)
			.set({
				status: "failed",
				outcome: "控制面在执行时重启了，结果未知：请看原请求作用的资源，需要的话重新发起",
			})
			.where(eq(pendingOperations.status, "executing"))
			.returning({ id: pendingOperations.id });
		return rows.length;
	}

	/**
	 * 存一个越权的请求（`access` 是会话令牌的身份）。同一个会话里待批准的、完全相同的请求返回已有的那条；待批准的已经有
	 * {@link PENDING_OPERATIONS_PER_SESSION} 条时拒绝。锁住会话那一行再数，和会话结束互斥：已经结束的会话不再存。
	 */
	async submit(access: Access, request: SubmittedRequest): Promise<PendingOperationAccepted> {
		const sessionId = access.sessionId;
		const project = access.project;
		const userId = access.userId;
		if (sessionId === null || project === null || userId === null) {
			throw new Error("待批准的操作只给会话令牌的请求");
		}
		const hash = requestHash(request.method, request.path, request.body);
		const result = await this.deps.db.transaction(async (tx) => {
			const [session] = await tx
				.select({ status: sessions.status })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.for("update");
			if (session === undefined || session.status === "ended") {
				throw new PendingOperationRefused(
					409,
					"session_ended",
					"会话已经结束，不能再提交待批准的操作",
				);
			}
			const [same] = await tx
				.select()
				.from(pendingOperations)
				.where(
					and(
						eq(pendingOperations.sessionId, sessionId),
						eq(pendingOperations.requestHash, hash),
						eq(pendingOperations.status, "pending"),
					),
				);
			if (same !== undefined) return { row: same, event: undefined };
			const [pending] = await tx
				.select({ n: count() })
				.from(pendingOperations)
				.where(
					and(eq(pendingOperations.sessionId, sessionId), eq(pendingOperations.status, "pending")),
				);
			if ((pending?.n ?? 0) >= PENDING_OPERATIONS_PER_SESSION) {
				throw new PendingOperationRefused(
					409,
					"pending_operations_full",
					`这个会话已经有 ${PENDING_OPERATIONS_PER_SESSION} 条待批准的操作：先请人处理已有的，再提交新的`,
				);
			}
			const [row] = await tx
				.insert(pendingOperations)
				.values({
					id: randomUUID(),
					projectId: project,
					sessionId,
					requestedByUserId: userId,
					kind: request.kind,
					method: request.method,
					path: request.path,
					body: request.body ?? null,
					route: request.route,
					params: request.params,
					requestHash: hash,
					reason: request.reason,
					status: "pending",
					createdAt: this.deps.clock.now(),
				})
				.returning();
			if (row === undefined) throw new Error("待批准的操作没有写进去");
			const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(row));
			return { row, event };
		});
		if (result.event) this.deps.sessions.announce(sessionId, result.event);
		return { pending_operation: await this.#view(result.row), message: ACCEPTED_MESSAGE };
	}

	/** 一个会话的操作（新的在前）；`status` 给了只列这一种。 */
	async listSession(
		sessionId: string,
		status?: PendingOperationStatus,
	): Promise<PendingOperationView[]> {
		const rows = await this.deps.db
			.select()
			.from(pendingOperations)
			.where(
				and(
					eq(pendingOperations.sessionId, sessionId),
					status === undefined ? undefined : eq(pendingOperations.status, status),
				),
			)
			.orderBy(desc(pendingOperations.createdAt));
		return this.#views(rows);
	}

	/** 一个项目的操作（新的在前，最多 200 条）；`status` 给了只列这一种。 */
	async listProject(
		project: ProjectId,
		status?: PendingOperationStatus,
	): Promise<PendingOperationView[]> {
		const rows = await this.deps.db
			.select()
			.from(pendingOperations)
			.where(
				and(
					eq(pendingOperations.projectId, project),
					status === undefined ? undefined : eq(pendingOperations.status, status),
				),
			)
			.orderBy(desc(pendingOperations.createdAt))
			.limit(200);
		return this.#views(rows);
	}

	/** 会话里的一条操作；不在这个会话里的当作没有。 */
	async get(sessionId: string, id: string): Promise<PendingOperationView | undefined> {
		const [row] = await this.deps.db
			.select()
			.from(pendingOperations)
			.where(and(eq(pendingOperations.id, id), eq(pendingOperations.sessionId, sessionId)));
		return row && this.#view(row);
	}

	/** 拒绝（`approver` 是人的身份）：只有待批准的能拒绝；拒绝的人要有这一种操作要的范围。 */
	async reject(sessionId: string, id: string, approver: Access): Promise<PendingOperationView> {
		const result = await this.deps.db.transaction(async (tx) => {
			const row = await this.#lockPending(tx, sessionId, id, approver);
			const [updated] = await tx
				.update(pendingOperations)
				.set({
					status: "rejected",
					decidedByUserId: approver.userId,
					decidedAt: this.deps.clock.now(),
				})
				.where(and(eq(pendingOperations.id, row.id), eq(pendingOperations.status, "pending")))
				.returning();
			if (updated === undefined) throw new Error("待批准的操作在锁住之后变了");
			const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
			return { row: updated, event };
		});
		this.deps.sessions.announce(sessionId, result.event);
		return this.#view(result.row);
	}

	/**
	 * 批准（`approver` 是人的身份）并执行：
	 * 1. 锁住操作和会话那一行（会话共享锁，和结束会话互斥）：只有待批准的能批准；批准人要有这一种要的范围（403，操作不变）；
	 *    发起人此刻没有这项权限了（降级、移出、停用）就作废（409 `operation_void`）。通过的改成 `executing`，提交。
	 * 2. 核对存下的请求的哈希；从库里读批准人（被停用的不执行）；造一张批准执行的票据，在进程内把原请求重新走一遍同一条路由：
	 *    访问检查按批准人此刻的角色、乐观锁、预检照常生效。
	 * 3. 结果（状态码和响应）记在操作上：2xx 是 `succeeded`，别的是 `failed`，原因取响应里的说明。
	 */
	async approve(sessionId: string, id: string, approver: Access): Promise<PendingOperationView> {
		const app = this.#app;
		if (app === undefined) throw new Error("待批准的操作还没有接上应用（attach）");
		const decided = await this.deps.db.transaction(async (tx) => {
			const row = await this.#lockPending(tx, sessionId, id, approver);
			const lost = await this.#requesterLost(tx, row);
			const now = this.deps.clock.now();
			const [updated] = await tx
				.update(pendingOperations)
				.set(
					lost === undefined
						? { status: "executing", decidedByUserId: approver.userId, decidedAt: now }
						: { status: "void", outcome: lost },
				)
				.where(and(eq(pendingOperations.id, row.id), eq(pendingOperations.status, "pending")))
				.returning();
			if (updated === undefined) throw new Error("待批准的操作在锁住之后变了");
			const event =
				lost === undefined
					? undefined
					: await this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
			const [session] = await tx
				.select({ id: sessions.id, title: sessions.title })
				.from(sessions)
				.where(eq(sessions.id, sessionId));
			return { row: updated, lost, event, session };
		});
		if (decided.event) this.deps.sessions.announce(sessionId, decided.event);
		if (decided.lost !== undefined) {
			throw new DecisionRefused(409, "operation_void", decided.lost, await this.#view(decided.row));
		}
		const outcome = await this.#execute(app, decided.row, decided.session, approver);
		const finished = await this.deps.db.transaction(async (tx) => {
			const [updated] = await tx
				.update(pendingOperations)
				.set(outcome)
				.where(
					and(eq(pendingOperations.id, decided.row.id), eq(pendingOperations.status, "executing")),
				)
				.returning();
			if (updated === undefined) return { row: undefined, event: undefined };
			const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
			return { row: updated, event };
		});
		if (finished.event) this.deps.sessions.announce(sessionId, finished.event);
		const [row] = finished.row
			? [finished.row]
			: await this.deps.db.select().from(pendingOperations).where(eq(pendingOperations.id, id));
		if (row === undefined) throw new Error("待批准的操作不见了");
		return this.#view(row);
	}

	/** 以批准人的身份重放原请求，得出要记在操作上的结果。不抛：出错也是一种结果（`failed`）。 */
	async #execute(
		app: FastifyInstance,
		row: Row,
		session: { id: string; title: string } | undefined,
		approver: Access,
	): Promise<Pick<Row, "status" | "resultStatus" | "resultBody" | "outcome">> {
		const failed = (outcome: string) => ({
			status: "failed" as const,
			resultStatus: null,
			resultBody: null,
			outcome,
		});
		if (requestHash(row.method, row.path, row.body) !== row.requestHash) {
			return failed("存下的请求和提交时不一致，没有执行");
		}
		const [user] = await this.deps.db
			.select({
				id: users.id,
				displayName: users.displayName,
				disabledAt: users.disabledAt,
				isPlatformAdmin: users.isPlatformAdmin,
			})
			.from(users)
			.where(eq(users.id, approver.userId ?? ""));
		if (user === undefined || user.disabledAt !== null || session === undefined) {
			return failed("批准人已经被停用，没有执行");
		}
		const ticket = this.deps.guard.issueApproval({
			user,
			sessionId: row.sessionId,
			project: row.projectId,
			tokenName: sessionTokenName(session),
			route: row.route,
			params: row.params,
		});
		try {
			const response = await app.inject({
				method: row.method as "POST",
				url: row.path,
				headers: {
					[APPROVAL_HEADER]: ticket,
					...(row.body === null ? {} : { "content-type": "application/json" }),
				},
				...(row.body === null ? {} : { payload: JSON.stringify(row.body) }),
			});
			let body: unknown = response.body;
			try {
				body = JSON.parse(response.body);
			} catch {
				// 不是 JSON 的响应原样存成字符串。
			}
			const ok = response.statusCode >= 200 && response.statusCode < 300;
			return {
				status: ok ? "succeeded" : "failed",
				resultStatus: response.statusCode,
				resultBody: body,
				outcome: ok ? null : (errorMessage(body) ?? `执行失败：HTTP ${response.statusCode}`),
			};
		} catch (error) {
			return failed(`执行时出错：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.deps.guard.revokeApproval(ticket);
		}
	}

	/** 锁住会话（共享）和操作：不在这个会话里 404；不是待批准的 409；处理的人没有这一种要的范围 403。 */
	async #lockPending(tx: Tx, sessionId: string, id: string, approver: Access): Promise<Row> {
		await tx
			.select({ id: sessions.id })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.for("share");
		const [row] = await tx
			.select()
			.from(pendingOperations)
			.where(and(eq(pendingOperations.id, id), eq(pendingOperations.sessionId, sessionId)))
			.for("update");
		if (row === undefined) throw new DecisionRefused(404, "not_found", "没有这条待批准的操作");
		if (row.status !== "pending") {
			throw new DecisionRefused(
				409,
				"operation_not_pending",
				`这条操作已经不是待批准的了（${row.status}）`,
				await this.#view(row),
			);
		}
		const needed = APPROVABLE_SCOPES[row.kind];
		if (!approver.scopes.includes(needed)) {
			throw new DecisionRefused(
				403,
				"forbidden",
				`处理这条操作（${APPROVABLE_KIND_LABELS[row.kind]}）要有「${SCOPE_LABELS[needed]}」范围`,
			);
		}
		return row;
	}

	/** 发起人此刻还有没有这一种要的范围（停用、移出、降级都算没有）：没有时返回原因。 */
	async #requesterLost(tx: Tx, row: Row): Promise<string | undefined> {
		const [user] = await tx
			.select({ disabledAt: users.disabledAt, isPlatformAdmin: users.isPlatformAdmin })
			.from(users)
			.where(eq(users.id, row.requestedByUserId));
		const [member] = await tx
			.select({ role: projectMembers.role })
			.from(projectMembers)
			.where(
				and(
					eq(projectMembers.projectId, row.projectId),
					eq(projectMembers.userId, row.requestedByUserId),
				),
			);
		const needed = APPROVABLE_SCOPES[row.kind];
		if (user === undefined || user.disabledAt !== null) return "发起人已经被停用，操作作废";
		if (!userScopes(user, member?.role ?? null).includes(needed)) {
			return `发起人此刻已经没有「${SCOPE_LABELS[needed]}」范围（被降级或移出了项目），操作作废`;
		}
		return undefined;
	}

	async #views(rows: Row[]): Promise<PendingOperationView[]> {
		const names = await this.#names(rows.flatMap((r) => [r.requestedByUserId, r.decidedByUserId]));
		return rows.map((row) => viewOf(row, names));
	}

	async #view(row: Row): Promise<PendingOperationView> {
		return viewOf(row, await this.#names([row.requestedByUserId, row.decidedByUserId]));
	}

	async #names(ids: Array<string | null>): Promise<Map<string, string>> {
		const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
		const names = new Map<string, string>();
		for (const id of wanted) {
			const [user] = await this.deps.db
				.select({ displayName: users.displayName })
				.from(users)
				.where(eq(users.id, id));
			if (user) names.set(id, user.displayName);
		}
		return names;
	}
}

function viewOf(row: Row, names: ReadonlyMap<string, string>): PendingOperationView {
	return {
		id: row.id,
		project: row.projectId,
		session_id: row.sessionId,
		kind: row.kind,
		method: row.method,
		path: row.path,
		reason: row.reason,
		status: row.status,
		requested_by: names.get(row.requestedByUserId) ?? "",
		created_at: row.createdAt.toISOString(),
		decided_by: row.decidedByUserId === null ? null : (names.get(row.decidedByUserId) ?? ""),
		decided_at: row.decidedAt?.toISOString() ?? null,
		result: row.resultStatus === null ? null : { status: row.resultStatus, body: row.resultBody },
		outcome: row.outcome,
	};
}

function eventOf(row: Row) {
	return {
		operation_id: row.id,
		kind: row.kind,
		status: row.status,
		method: row.method,
		path: row.path,
		result_status: row.resultStatus,
		outcome: row.outcome,
	};
}

/** 错误响应里的说明（`{error: {message}}`）。 */
function errorMessage(body: unknown): string | undefined {
	if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
	const error = (body as { error: unknown }).error;
	if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
	const message = (error as { message: unknown }).message;
	return typeof message === "string" ? message : undefined;
}
