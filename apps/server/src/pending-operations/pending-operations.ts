// 待批准的操作（#496，ADR 0029「助手会话」）：会话令牌越权、可以批准的写请求存成一条（`submit`，契约路由在访问检查说「可以批准」时调），
// 人批准之后控制面以批准人的身份把原请求在进程内重新走一遍同一条路由（Fastify 的 `inject`，带一张只能在进程内造出的批准执行票据，
// 见 `AccessGuard.issueApproval`），结果记在这条操作上。状态只往前走，每次转移都是带「前一个状态」条件的更新。
import { createHash, createHmac, randomUUID } from "node:crypto";
import {
	APPROVABLE_KIND_LABELS,
	APPROVABLE_SCOPES,
	type ApprovableKind,
	PENDING_OPERATIONS_PER_SESSION,
	type PendingOperationAccepted,
	type PendingOperationDecision,
	type PendingOperationStatus,
	type PendingOperationView,
	type PersistedSessionEvent,
	SCOPE_LABELS,
} from "@sfly/schema";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Access, AccessGuard } from "../auth/access-guard.js";
import { userScopes } from "../auth/scopes.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { isStorageError } from "../db/errors.js";
import { pendingOperations, projectMembers, sessions, users } from "../db/schema.js";
import { limitWriteLockWait } from "../db/write-waits.js";
import type { OrchestrationStore } from "../orchestrations/orchestration-store.js";
import type { ProjectId } from "../projects/project-id.js";
import { open, seal } from "../secrets/seal.js";
import type { SessionStore } from "../sessions/session-store.js";
import { sessionTokenName } from "../sessions/session-tokens.js";
import type { PendingArchives, SpooledArchive } from "./archives.js";
import { type StoredSummary, summarize } from "./summary.js";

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
	/** 原样的请求体：加密存下，批准后原样重放。 */
	body: unknown;
	/**
	 * 上传的归档（发布正式版本）：已经按流写进数据目录的临时文件（`PendingArchives.spool`），这时 `body` 是 null。
	 * 存成操作时改名成 `<操作 ID>.sflypkg`；重复提交、没存上时删掉。
	 */
	archive?: SpooledArchive;
	/** 按契约解析之后的请求体（补上默认值，和处理函数拿到的一样）：算摘要用，不存。没给时用 `body`。 */
	parsedBody?: unknown;
	/** 「用没勾选的 Agent」要放开的 Agent（`kind = 'agent'` 才有）。 */
	approvedAgents?: readonly string[];
}

/** 请求的 HMAC 里请求体的那一部分：上传的归档按 sha256 算（同一份归档是同一个请求），别的是 JSON 请求体。 */
const hashedBody = (body: unknown, archiveSha256: string | undefined) =>
	archiveSha256 === undefined ? body : { archive_sha256: archiveSha256 };

/** 规范化的 JSON（对象的键排序）：同一个请求得到同一个 HMAC。 */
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

/**
 * 方法、路径和请求体的 HMAC（钥匙是钥匙文件派生的）：认出重复提交的请求，执行前再核对一次存下的请求没有变。用 HMAC 不用普通哈希：
 * 请求体里可能有短的 secret 值，普通哈希能拿候选值去试。
 */
function requestHash(key: Buffer, method: string, path: string, body: unknown): string {
	const hmacKey = createHash("sha256").update(key).update("sfly pending operation").digest();
	return createHmac("sha256", hmacKey)
		.update(JSON.stringify([method, path, canonical(body ?? null)]))
		.digest("hex");
}

/** 请求体的密文的附加数据：挪到别的操作上解不开。 */
const bodyAad = (id: string) => `pending_operations:${id}`;

/** 拒绝、批准前的核对没通过：事务里只带回原因和那一行，错误的视图在事务外面组装（不在拿着连接时另取连接）。 */
type Refusal = {
	refused: { status: 403 | 404 | 409; code: DecisionRefused["code"]; message: string; row?: Row };
};

/** 已执行的操作的结果没记上时，隔多久再记一次（毫秒）。 */
const UNRECORDED_RETRY_MS = 5_000;

/** 原请求已经执行、结果还没有记进库里的操作：结果先留在进程里，记上之后删。 */
type Unrecorded = {
	sessionId: string;
	approverUserId: string | null;
	outcome: Pick<Row, "status" | "resultStatus" | "outcome">;
	response: unknown;
};

export class PendingOperations {
	#app: FastifyInstance | undefined;
	readonly #unrecorded = new Map<string, Unrecorded>();

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			sessions: SessionStore;
			guard: Pick<AccessGuard, "issueApproval" | "revokeApproval">;
			/** 钥匙文件里的钥匙（`secrets/vault-key.ts`）：请求体加密、请求的 HMAC。 */
			key: Buffer;
			/** 发布正式版本的归档放在数据目录里（`archives.ts`）。 */
			archives: PendingArchives;
			/** 场景的存储：请求的摘要按保存的路走（`summary.ts`）。 */
			orchestrations: OrchestrationStore;
			/** 算请求的摘要（`summary.ts` 的 `summarize`；测试换成会出错的）。 */
			summarize?: typeof summarize;
			/** 摘要算不出来时记一条（带操作 ID，不带请求体）。 */
			logError?: (message: string, fields: Record<string, unknown>) => void;
		},
	) {}

	/** 上传的归档写在哪里（上传路由的请求体解析器按流写进去）。 */
	get archives(): PendingArchives {
		return this.deps.archives;
	}

	/** 写事务的第一条语句（{@link limitWriteLockWait}）：别的写没有做完时，这一次请求回滚。 */
	#limitLockWait(tx: Tx): Promise<void> {
		return limitWriteLockWait(this.deps.db, tx);
	}

	/**
	 * 删掉没有对应的待批准、执行中的操作的归档（启动时和周期清理调；刚写的不动，见 `PendingArchives.sweep`）。返回删了几个。
	 */
	async sweepArchives(): Promise<number> {
		return this.deps.archives.sweep(async (ids) => {
			const rows = await this.deps.db
				.select({ id: pendingOperations.id })
				.from(pendingOperations)
				.where(
					and(
						inArray(pendingOperations.id, ids),
						inArray(pendingOperations.status, ["pending", "executing"]),
					),
				);
			return new Set(rows.map((row) => row.id));
		}, this.deps.clock.now());
	}

	/** 重放原请求用的应用（路由都注册好之后调用）。 */
	attach(app: FastifyInstance): void {
		this.#app = app;
	}

	/**
	 * 控制面启动时：上次在执行中途退出、留在 `executing` 的操作记成失败，结果未知（不自动重做：原请求不一定能做两次），
	 * 每一条记一条会话事件。返回改了几条。
	 */
	async recover(): Promise<number> {
		const stuck = await this.deps.db
			.select({ id: pendingOperations.id, sessionId: pendingOperations.sessionId })
			.from(pendingOperations)
			.where(eq(pendingOperations.status, "executing"));
		let n = 0;
		for (const op of stuck) {
			const done = await this.#finish(op.sessionId, op.id, {
				status: "failed",
				resultStatus: null,
				outcome: "控制面在执行时重启了，结果未知：请看原请求作用的资源，需要的话重新发起",
			});
			if (done) n += 1;
		}
		return n;
	}

	/**
	 * 存一个越权的请求（`access` 是会话令牌的身份）。同一个会话里待批准的、完全相同的请求返回已有的那条；待批准的已经有
	 * {@link PENDING_OPERATIONS_PER_SESSION} 条时拒绝。锁住会话那一行再数，和会话结束互斥：已经结束的会话不再存。
	 * 请求体加密存放（可能带着 secret 的原值，业务层还没检查）。
	 */
	async submit(access: Access, request: SubmittedRequest): Promise<PendingOperationAccepted> {
		const archive = request.archive;
		const hash = requestHash(
			this.deps.key,
			request.method,
			request.path,
			hashedBody(request.body, archive?.sha256),
		);
		// 归档：存上了改名成这条操作的；重复提交（拿回已有的那条）、没存上（会话已结束、太多了、出错）都删掉临时文件。
		let kept = false;
		try {
			return await this.#submit(access, request, hash, () => {
				kept = true;
			});
		} finally {
			if (archive !== undefined && !kept) await this.deps.archives.discard(archive);
		}
	}

	async #submit(
		access: Access,
		request: SubmittedRequest,
		hash: string,
		markKept: () => void,
	): Promise<PendingOperationAccepted> {
		const sessionId = access.sessionId;
		const project = access.project;
		const userId = access.userId;
		if (sessionId === null || project === null || userId === null) {
			throw new Error("待批准的操作只给会话令牌的请求");
		}
		// 摘要在事务外算（只读）：读的是提交这一刻的场景、预设，批准时它们可能又变了，摘要说的是提交时要做什么。
		// 读库、连接出错不接住：这次提交 500（存操作也要用同一个库）。计算本身出错：照样存操作，摘要记「算不出来」，
		// 卡片上写出来，存下之后记一条日志。
		let summary: StoredSummary | null;
		let failure: unknown;
		try {
			summary = await (this.deps.summarize ?? summarize)(
				{ db: this.deps.db, orchestrations: this.deps.orchestrations },
				{
					route: request.route,
					params: request.params,
					body: "parsedBody" in request ? request.parsedBody : request.body,
					sessionId,
				},
			);
		} catch (error) {
			if (isStorageError(error)) throw error;
			failure = error;
			summary = { state: "unavailable", reason: "calculation_failed" };
		}
		let archivedId: string | undefined;
		const result = await this.deps.db
			.transaction(async (tx) => {
				await this.#limitLockWait(tx);
				const [session] = await tx
					.select({ status: sessions.status })
					.from(sessions)
					.where(eq(sessions.id, sessionId))
					.for("no key update");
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
						and(
							eq(pendingOperations.sessionId, sessionId),
							eq(pendingOperations.status, "pending"),
						),
					);
				if ((pending?.n ?? 0) >= PENDING_OPERATIONS_PER_SESSION) {
					throw new PendingOperationRefused(
						409,
						"pending_operations_full",
						`这个会话已经有 ${PENDING_OPERATIONS_PER_SESSION} 条待批准的操作：先请人处理已有的，再提交新的`,
					);
				}
				const id = randomUUID();
				const [row] = await tx
					.insert(pendingOperations)
					.values({
						id,
						projectId: project,
						sessionId,
						requestedByUserId: userId,
						kind: request.kind,
						method: request.method,
						path: request.path,
						bodySealed:
							request.body == null
								? null
								: seal(this.deps.key, bodyAad(id), Buffer.from(JSON.stringify(request.body))),
						route: request.route,
						summary,
						params: request.params,
						approvedAgents:
							request.approvedAgents === undefined ? null : [...request.approvedAgents],
						requestHash: hash,
						reason: request.reason,
						status: "pending",
						createdAt: this.deps.clock.now(),
						archiveSize: request.archive?.size ?? null,
					})
					.returning();
				if (row === undefined) throw new Error("待批准的操作没有写进去");
				// 会话事件先写，改名放在最后：事务没成时不留下归档文件；改名失败整条不存。
				const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(row));
				if (request.archive !== undefined) {
					await this.deps.archives.keep(request.archive, id);
					archivedId = id;
					markKept();
				}
				return { row, event };
			})
			.catch(async (error: unknown) => {
				if (archivedId !== undefined) await this.#dropUncommittedArchive(archivedId);
				throw error;
			});
		if (result.event) this.deps.sessions.announce(sessionId, result.event);
		if (failure !== undefined && result.event) {
			// 只记这条操作和出错的种类、说明，不带请求体（可能带着 secret 的原值）。
			this.deps.logError?.("待批准的操作的摘要算不出来", {
				operationId: result.row.id,
				route: request.route,
				error: failure instanceof Error ? failure.name : typeof failure,
			});
		}
		return { pending_operation: await this.#view(result.row), message: ACCEPTED_MESSAGE };
	}

	/**
	 * 归档改名之后事务没成：查得到这条操作就保留；查得到没有这条操作（已知没有提交）就删掉这一次的归档；
	 * 查不到结果（提交结果不明）时保留，由周期清理按「有没有对应的操作」核对。
	 */
	async #dropUncommittedArchive(id: string): Promise<void> {
		try {
			const rows = await this.deps.db
				.select({ id: pendingOperations.id })
				.from(pendingOperations)
				.where(eq(pendingOperations.id, id));
			if (rows.length === 0) await this.deps.archives.remove(id);
		} catch {
			// 保留。
		}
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

	/**
	 * 一个项目的操作（新的在前，最多 200 条）；`status` 给了只列这一种。`onlySession` 给了只列这个会话的（会话令牌只看得到
	 * 自己的会话，和按会话定位的接口一样）。
	 */
	async listProject(
		project: ProjectId,
		status?: PendingOperationStatus,
		onlySession?: string,
	): Promise<PendingOperationView[]> {
		const rows = await this.deps.db
			.select()
			.from(pendingOperations)
			.where(
				and(
					eq(pendingOperations.projectId, project),
					status === undefined ? undefined : eq(pendingOperations.status, status),
					onlySession === undefined ? undefined : eq(pendingOperations.sessionId, onlySession),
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
	async reject(sessionId: string, id: string, approver: Access): Promise<PendingOperationDecision> {
		const result = await this.deps.db.transaction(
			async (tx): Promise<Refusal | { row: Row; event: PersistedSessionEvent }> => {
				await this.#limitLockWait(tx);
				const locked = await this.#lockPending(tx, sessionId, id, approver);
				if ("refused" in locked) return locked;
				const [updated] = await tx
					.update(pendingOperations)
					.set({
						status: "rejected",
						decidedByUserId: approver.userId,
						decidedAt: this.deps.clock.now(),
					})
					.where(and(eq(pendingOperations.id, id), eq(pendingOperations.status, "pending")))
					.returning();
				if (updated === undefined) throw new Error("待批准的操作在锁住之后变了");
				const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
				return { row: updated, event };
			},
		);
		if ("refused" in result) throw await this.#refusal(result);
		this.deps.sessions.announce(sessionId, result.event);
		// 拒绝了不再执行：归档马上删（删不掉的由清理删）。
		if (result.row.archiveSize !== null) await this.#removeArchive(id);
		return { pending_operation: await this.#view(result.row), response: null };
	}

	/**
	 * 批准（`approver` 是人的身份）并执行：
	 * 1. 先锁会话那一行（和写会话事件、结束会话同一把锁、同一个顺序：会话 → 操作），再锁操作：只有待批准的能批准；批准人要有这一种
	 *    要的范围（403，操作不变）；发起人此刻没有这项权限了（降级、移出、停用）就作废（409 `operation_void`）。通过的改成
	 *    `executing`、记事件，提交。
	 * 2. 准备：核对存下的请求的 HMAC、解开请求体、造一张批准执行的票据（批准人此刻的样子在票据用掉时由访问检查读）。准备出错的
	 *    记失败「没有执行」。
	 * 3. 在进程内把原请求重新走一遍同一条路由：访问检查、乐观锁、预检照常生效。结果记在操作上：2xx 是 `succeeded`，别的是 `failed`，
	 *    原因取响应里的说明；重放本身抛错的，原请求可能做了一部分，记「结果未知」。响应只在这一次返回，不存。
	 */
	async approve(
		sessionId: string,
		id: string,
		approver: Access,
	): Promise<PendingOperationDecision> {
		const app = this.#app;
		if (app === undefined) throw new Error("待批准的操作还没有接上应用（attach）");
		// 同一个批准人重试一条原请求已经执行、结果还没记上的操作：补记结果，返回已有的结果，原请求不再执行。
		const known = this.#unrecorded.get(id);
		if (
			known !== undefined &&
			known.sessionId === sessionId &&
			known.approverUserId === approver.userId
		) {
			await this.#settle(id);
			return this.#decisionOf(sessionId, id, known);
		}
		const decided = await this.deps.db.transaction(
			async (tx): Promise<Refusal | { row: Row; event: PersistedSessionEvent; title: string }> => {
				await this.#limitLockWait(tx);
				const locked = await this.#lockPending(tx, sessionId, id, approver);
				if ("refused" in locked) return locked;
				const lost = await this.#requesterLost(tx, locked.row);
				const now = this.deps.clock.now();
				const [updated] = await tx
					.update(pendingOperations)
					.set(
						lost === undefined
							? { status: "executing", decidedByUserId: approver.userId, decidedAt: now }
							: { status: "void", outcome: lost },
					)
					.where(and(eq(pendingOperations.id, id), eq(pendingOperations.status, "pending")))
					.returning();
				if (updated === undefined) throw new Error("待批准的操作在锁住之后变了");
				const event = await this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
				if (lost !== undefined) {
					return {
						refused: { status: 409, code: "operation_void", message: lost, row: updated },
						event,
					};
				}
				return { row: updated, event, title: locked.title };
			},
		);
		if ("event" in decided && decided.event) this.deps.sessions.announce(sessionId, decided.event);
		if ("refused" in decided) {
			// 这一次把它作废了（`operation_void` 只在本次事务把 pending 改成 void 时回）：不再执行，归档马上删。别的拒绝不删：
			// 409 `operation_not_pending` 可能是别人的批准正在执行它，它的归档还要用。
			if (decided.refused.code === "operation_void" && decided.refused.row?.archiveSize != null) {
				await this.#removeArchive(id);
			}
			throw await this.#refusal(decided);
		}
		const { outcome, response } = await this.#execute(app, decided.row, decided.title, approver);
		// 原请求已经执行了：结果先留住，再记进库里；记不上也要把已有的结果回给调用方（不回「没有生效」），之后补记。
		const executed: Unrecorded = {
			sessionId,
			approverUserId: approver.userId,
			outcome,
			response,
		};
		this.#unrecorded.set(id, executed);
		await this.#settle(id);
		// 执行过了（成功、失败都不会再执行）：归档删掉。
		if (decided.row.archiveSize !== null) await this.#removeArchive(id);
		return this.#decisionOf(sessionId, id, executed);
	}

	/** 把已执行的操作的结果记进库里（记上就不用留了）；记不上的留在进程里，同一个批准人重试时、和隔一会儿都会再试。不抛。 */
	async #settle(id: string): Promise<void> {
		const known = this.#unrecorded.get(id);
		if (known === undefined) return;
		try {
			await this.#finish(known.sessionId, id, known.outcome);
			this.#unrecorded.delete(id);
		} catch {
			// 留着：结果已经确定，隔一会儿再记。
			const timer = setTimeout(() => void this.#settle(id), UNRECORDED_RETRY_MS);
			timer.unref();
		}
	}

	/** 一条已经执行的操作现在的样子和这一次的响应：库里的行（记不上时用留住的结果盖在上面）。 */
	async #decisionOf(
		sessionId: string,
		id: string,
		known: Unrecorded,
	): Promise<PendingOperationDecision> {
		const [row] = await this.deps.db
			.select()
			.from(pendingOperations)
			.where(and(eq(pendingOperations.id, id), eq(pendingOperations.sessionId, sessionId)));
		if (row === undefined) throw new Error("待批准的操作不见了");
		return { pending_operation: await this.#view(row), response: known.response };
	}

	/** 结果还没记上的操作：行上盖着留住的结果（原请求已经执行过了，不能再显示成「执行中」）。 */
	#overlay(row: Row): Row {
		const known = this.#unrecorded.get(row.id);
		return known !== undefined && row.status === "executing" ? { ...row, ...known.outcome } : row;
	}

	/** 删掉一条操作的归档；出错只是留给清理（不影响已经记下的结果）。 */
	async #removeArchive(id: string): Promise<void> {
		try {
			await this.deps.archives.remove(id);
		} catch {
			// 清理（sweepArchives）会再删。
		}
	}

	/**
	 * 执行中的操作落到终态、记事件（先锁会话，再改操作）；已经不是执行中的不动，返回 false。
	 * 不设请求路径的等待上限：原动作已经生效，结果必须记下。
	 */
	async #finish(
		sessionId: string,
		id: string,
		outcome: Pick<Row, "status" | "resultStatus" | "outcome">,
	): Promise<boolean> {
		const done = await this.deps.db.transaction(async (tx) => {
			await tx
				.select({ id: sessions.id })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.for("no key update");
			const [updated] = await tx
				.update(pendingOperations)
				.set(outcome)
				.where(and(eq(pendingOperations.id, id), eq(pendingOperations.status, "executing")))
				.returning();
			if (updated === undefined) return undefined;
			return this.deps.sessions.recordOperation(tx, sessionId, eventOf(updated));
		});
		if (done) this.deps.sessions.announce(sessionId, done);
		return done !== undefined;
	}

	/** 以批准人的身份重放原请求，得出要记在操作上的结果和这一次的响应。不抛：出错也是一种结果（`failed`）。 */
	async #execute(
		app: FastifyInstance,
		row: Row,
		title: string,
		approver: Access,
	): Promise<{ outcome: Pick<Row, "status" | "resultStatus" | "outcome">; response: unknown }> {
		const failed = (outcome: string) => ({
			outcome: { status: "failed" as const, resultStatus: null, outcome },
			response: null,
		});
		let ticket: string;
		let payload: string | Buffer | undefined;
		let headers: Record<string, string> = {};
		try {
			if (row.archiveSize !== null) {
				// 发布正式版本：把数据目录里那份归档读进来**一次**，按这份字节算 sha256、和提交时的请求核对，再把**同一份字节**
				// 当请求体交给上传路由：核对过的就是发布的，两次读之间文件变了也发布不了没核对过的内容。（上传路由本来就把归档读进内存。）
				const bytes = await this.deps.archives.read(row.id);
				if (bytes === undefined) return failed("上传的归档已经不在了，没有执行");
				const sha256 = createHash("sha256").update(bytes).digest("hex");
				if (
					requestHash(this.deps.key, row.method, row.path, hashedBody(null, sha256)) !==
					row.requestHash
				) {
					return failed("存下的请求和提交时不一致，没有执行");
				}
				payload = bytes;
				headers = { "content-type": "application/octet-stream" };
			}
			const body =
				row.archiveSize !== null || row.bodySealed === null
					? null
					: (JSON.parse(
							open(
								this.deps.key,
								bodyAad(row.id),
								row.bodySealed,
								"待批准的操作的请求体",
							).toString(),
						) as unknown);
			if (
				row.archiveSize === null &&
				requestHash(this.deps.key, row.method, row.path, body) !== row.requestHash
			) {
				return failed("存下的请求和提交时不一致，没有执行");
			}
			if (approver.userId === null) return failed("批准人没有用户，没有执行");
			if (row.archiveSize === null && body !== null) {
				payload = JSON.stringify(body);
				headers = { "content-type": "application/json" };
			}
			ticket = this.deps.guard.issueApproval({
				userId: approver.userId,
				sessionId: row.sessionId,
				project: row.projectId,
				tokenName: sessionTokenName({ id: row.sessionId, title }),
				route: row.route,
				params: row.params,
				...(row.approvedAgents === null ? {} : { approvedAgents: row.approvedAgents }),
			});
		} catch {
			// 说明里不带原因的细节（可能是请求体里的东西）。
			return failed("准备执行时出错，没有执行");
		}
		try {
			const response = await app.inject({
				method: row.method as "POST",
				url: row.path,
				headers: { [APPROVAL_HEADER]: ticket, ...headers },
				...(payload === undefined ? {} : { payload }),
			});
			let body: unknown = response.body;
			try {
				body = JSON.parse(response.body);
			} catch {
				// 不是 JSON 的响应原样返回字符串。
			}
			const ok = response.statusCode >= 200 && response.statusCode < 300;
			return {
				outcome: {
					status: ok ? "succeeded" : "failed",
					resultStatus: response.statusCode,
					outcome: ok ? null : (errorMessage(body) ?? `执行失败：HTTP ${response.statusCode}`),
				},
				response: body,
			};
		} catch {
			return failed("执行时出错，原请求可能做了一部分，结果未知：请看原请求作用的资源");
		} finally {
			this.deps.guard.revokeApproval(ticket);
		}
	}

	/**
	 * 先锁会话那一行（`FOR NO KEY UPDATE`：写会话事件要的就是这把锁，一开始就拿，不从共享锁升级），再锁操作：
	 * 不在这个会话里 404；不是待批准的 409；处理的人没有这一种要的范围 403。
	 */
	async #lockPending(
		tx: Tx,
		sessionId: string,
		id: string,
		approver: Access,
	): Promise<Refusal | { row: Row; title: string }> {
		const [session] = await tx
			.select({ title: sessions.title })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.for("no key update");
		const [row] = await tx
			.select()
			.from(pendingOperations)
			.where(and(eq(pendingOperations.id, id), eq(pendingOperations.sessionId, sessionId)))
			.for("update");
		if (session === undefined || row === undefined) {
			return { refused: { status: 404, code: "not_found", message: "没有这条待批准的操作" } };
		}
		if (row.status !== "pending") {
			return {
				refused: {
					status: 409,
					code: "operation_not_pending",
					message: `这条操作已经不是待批准的了（${row.status}）`,
					row,
				},
			};
		}
		const needed = APPROVABLE_SCOPES[row.kind];
		if (!approver.scopes.includes(needed)) {
			return {
				refused: {
					status: 403,
					code: "forbidden",
					message: `处理这条操作（${APPROVABLE_KIND_LABELS[row.kind]}）要有「${SCOPE_LABELS[needed]}」范围`,
				},
			};
		}
		return { row, title: session.title };
	}

	/** 事务外面组装拒绝的错误（要读名字，不在事务里另取连接）。 */
	async #refusal({ refused }: Refusal): Promise<DecisionRefused> {
		return new DecisionRefused(
			refused.status,
			refused.code,
			refused.message,
			refused.row && (await this.#view(refused.row)),
		);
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
		return rows.map((row) => viewOf(this.#overlay(row), names));
	}

	async #view(row: Row): Promise<PendingOperationView> {
		return viewOf(
			this.#overlay(row),
			await this.#names([row.requestedByUserId, row.decidedByUserId]),
		);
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
		summary: row.summary ?? { state: "none" },
		agents: row.approvedAgents,
		status: row.status,
		requested_by: names.get(row.requestedByUserId) ?? "",
		created_at: row.createdAt.toISOString(),
		decided_by: row.decidedByUserId === null ? null : (names.get(row.decidedByUserId) ?? ""),
		decided_at: row.decidedAt?.toISOString() ?? null,
		result: row.resultStatus === null ? null : { status: row.resultStatus },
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
