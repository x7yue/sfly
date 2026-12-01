import { randomUUID } from "node:crypto";
import {
	type ApprovableKind,
	PERSISTED_SESSION_EVENT_TYPES,
	type PendingOperationStatus,
	type PersistedSessionEvent,
	type SessionEvent,
	SessionEventBody,
	type SessionGrants,
	type SessionStatus,
} from "@sfly/schema";
import { and, asc, desc, eq, gt, or, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { pendingOperations, sessionEvents, sessions } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { type FollowSink, follow } from "./follow.js";
import { SessionFeed } from "./session-feed.js";
import {
	type GrantChange,
	grantsWith,
	grantWouldExceedLimit,
	lockGrantTargets,
	writeGrantChange,
	writeGrants,
} from "./session-grants.js";
import { SessionQueries } from "./session-queries.js";
import {
	type AssistantSource,
	CONTROL_PLANE_ONLY_EVENTS,
	clip,
	DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS,
	type DropReason,
	dropReason,
	type EventRow,
	effectiveTurn,
	type Inserted,
	isLockTimeout,
	isPersistedType,
	lockSession,
	occupied,
	ProjectBusyError,
	parsePersistent,
	SessionNotFoundError,
	type SessionRow,
	type SnapshotBase,
	toEvent,
	violates,
} from "./session-rows.js";
import { issueSessionToken, maskSessionTokens, revokeSessionTokens } from "./session-tokens.js";

export {
	type AssistantSource,
	type DropReason,
	effectiveTurn,
	isLockTimeout,
	isPersistedType,
	SessionNotFoundError,
	type SessionRow,
	toListItem,
} from "./session-rows.js";

/** 开始排队的会话时一次最多看几个候选（跳过正在结束的）：队首的几个都被占着是不正常的，不为它多查。 */
const PROMOTE_CANDIDATES = 20;

/**
 * 会话和它的事件（GLOSSARY「会话」，ADR 0027，类型在 `@sfly/schema` 的 `sessions.ts`）：读写 `sessions`、`session_events`，
 * 并把事件发布给订阅这个会话的 SSE 连接。只存持久的几类事件（{@link PERSISTED_SESSION_EVENT_TYPES}），
 * 增量（文字、工具输出、思考、排队状态、快照）只发布不存。
 *
 * 这个模块在 `src/sessions/` 下，不碰 `src/actions/`（那是性能关键路径）。
 */
export class SessionStore extends SessionQueries {
	/** 发布：推送指针、现场和每个会话一条链（./session-feed.ts）；补推时读库用 {@link SessionQueries.after}。 */
	readonly #feed = new SessionFeed(this.deps, (sessionId, after, limit) =>
		this.after(sessionId, after, limit),
	);

	/** 内存里推送指针的个数（测试验证清理用；多了会顺手清掉闲置的）。 */
	get cursorCount(): number {
		return this.#feed.cursorCount;
	}

	/** 一轮结束、项目的位置空出来之后调用（见 {@link SessionStore.onTurnEnd}）。 */
	#turnEndListener: ((project: ProjectId, sessionId: string) => void) | undefined;

	/**
	 * 每个会话此刻这一轮里「确认送到」的插话（协议「插话」一节）：助手服务的 `steer_queue`（还没送到的完整列表）里出现过，
	 * 之后又收到过一份不含它的。助手服务决定结束一轮之后不再发 `steer_queue`，所以「不含它」只可能是送到了。只放内存：
	 * 控制面重启之后这一轮由兜底结束，没有确认的都按没有确认送到处理（保守）。
	 */
	readonly #steerSeen = new Map<
		string,
		{ turn: number; listed: Set<string>; delivered: Set<string> }
	>();

	/**
	 * 登记「一轮结束了」的监听（只有一个，会话服务用它让排队的会话开始）：`turn_end` 把会话从在做改回空闲、事务提交并发布
	 * 之后调用，参数是项目和会话；**不等它**（它在后台做事，抛的错自己处理）。不论这条 `turn_end` 是助手服务带回来的、控制面补的
	 * （停止、兜底）还是重复的，只要这一刻会话是从「在做」改回空闲的，都算。
	 */
	onTurnEnd(listener: (project: ProjectId, sessionId: string) => void): void {
		this.#turnEndListener = listener;
	}

	#turnEnded(project: ProjectId, sessionId: string): void {
		try {
			this.#turnEndListener?.(project, sessionId);
		} catch {
			// 监听自己处理错误；这里不能因为它让落库的调用失败。
		}
	}

	/** 会话令牌在事务里吊销了、事务已经提交：通知路由层关掉用它打开着的事件流（不等它；出错只记日志，吊销已经生效）。 */
	#tokensRevoked(tokenIds: readonly string[]): void {
		if (tokenIds.length === 0) return;
		try {
			this.deps.onTokensRevoked?.(tokenIds);
		} catch (error) {
			this.deps.onError?.("session token revocation not broadcast:", error);
		}
	}

	/**
	 * 会话令牌的写（触发、保存、恢复、复制）的事务里设置等行锁的上限（`SET LOCAL lock_timeout`，只在这个事务里有效）：超时这一次
	 * 请求以明确的错误结束、事务回滚（{@link isLockTimeout}，HTTP 503）。放在事务的第一条语句。
	 */
	async limitWriteLockWait(tx: Tx): Promise<void> {
		const ms = this.deps.writeLockTimeoutMs ?? DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS;
		await tx.execute(sql`select set_config('lock_timeout', ${`${ms}ms`}, true)`);
	}

	/** 改「联调时可以使用项目密钥」（#497）；会话不在了返回 undefined。 */
	async setUseProjectSecrets(id: string, value: boolean): Promise<SessionRow | undefined> {
		const [row] = await this.deps.db
			.update(sessions)
			.set({ useProjectSecrets: value })
			.where(eq(sessions.id, id))
			.returning();
		return row;
	}

	/**
	 * 新建一个空的会话（没有事件，不开始任何一轮；测试和以后的排队用）。`created_by_user_id` 是发起人的用户，
	 * #494 之前的请求没有用户。同一个项目已经有一个 `running` 的会话时，建一个 `running` 的会话抛 {@link ProjectBusyError}
	 * （数据库的唯一约束 `sessions_one_running_per_project`，并发的两个请求只有一个写得成）。
	 * 带第一轮的新建用 {@link createWithTurn}。
	 */
	async create(input: {
		project: ProjectId;
		title: string;
		status: SessionStatus;
		createdBy: string;
		createdByUserId: string | null;
	}): Promise<SessionRow> {
		const now = this.deps.clock.now();
		try {
			const [row] = await this.deps.db
				.insert(sessions)
				.values({
					id: randomUUID(),
					projectId: input.project,
					title: input.title,
					status: input.status,
					createdBy: input.createdBy,
					createdByUserId: input.createdByUserId,
					createdAt: now,
					lastActivityAt: now,
					queuedAt: input.status === "queued" ? now : null,
				})
				.returning();
			return row as SessionRow;
		} catch (error) {
			if (violates(error, "sessions_one_running_per_project")) {
				throw new ProjectBusyError(input.project);
			}
			throw error;
		}
	}

	/**
	 * 新建一个会话并开始它的第一轮：建会话、写 `user_message`、（项目里没有别的会话在做、也没有排队的时）写 `turn_started`，
	 * **在一个事务里**：不会有「在做、但这一轮没有开始」的会话。项目里已经有别的会话在做（`running`）或在排队（`queued`，
	 * 排队的先来，新来的不能插队）时，这个会话排队：状态是 `queued`、记下 `queued_at`、只写 `user_message`，结果是
	 * `queued`（#544）；两个并发的请求撞上唯一约束，输的那个排队。事件写不进去时整个事务回滚，不留下行。
	 * `user` 是这一轮开头用户的话（`user_message`），`turn_started` 由这里写。
	 * `grants` 是会话的勾选（#495，调用方已经去重、核对过范围）：同一个事务里核对它们在项目里并写下，核对不过抛
	 * `GrantTargetsNotFoundError`（./session-grants.ts），事务回滚，不留下会话。
	 */
	async createWithTurn(
		input: {
			project: ProjectId;
			title: string;
			createdBy: string;
			createdByUserId: string | null;
			grants?: SessionGrants | undefined;
			useProjectSecrets?: boolean;
		},
		user: SessionEventBody,
		started?: (sessionId: string, turn: number) => void,
	): Promise<{
		session: SessionRow;
		events: PersistedSessionEvent[];
		queued: boolean;
		/** 这一轮的会话令牌的原值（这一轮开始了、会话有发起人的用户时才有）：只交给 `commandEnv`。 */
		token?: string;
	}> {
		const id = randomUUID();
		return this.#feed.serial(id, async () => {
			const now = this.deps.clock.now();
			const attempt = (forceQueue: boolean) =>
				this.deps.db.transaction(async (tx) => {
					const queue = forceQueue || (await occupied(tx, input.project, id));
					const [row] = await tx
						.insert(sessions)
						.values({
							id,
							projectId: input.project,
							title: input.title,
							status: queue ? "queued" : "running",
							createdBy: input.createdBy,
							createdByUserId: input.createdByUserId,
							createdAt: now,
							lastActivityAt: now,
							currentTurn: queue ? 0 : 1,
							queuedAt: queue ? now : null,
							useProjectSecrets: input.useProjectSecrets ?? false,
						})
						.returning();
					const session = row as SessionRow;
					// 勾选：会话这一行刚插入、别的事务看不到，所以这里先锁它再锁勾选的东西不会和别的路径互相等。
					if (input.grants !== undefined) {
						await lockGrantTargets(tx, input.project, input.grants);
						await writeGrants(tx, session, input.grants);
					}
					const events: PersistedSessionEvent[] = [
						(await this.#insert(tx, session, parsePersistent(user), now)).event,
					];
					let issued: Awaited<ReturnType<typeof issueSessionToken>>;
					if (!queue) {
						const started = { type: "turn_started" as const, turn: 1 };
						events.push((await this.#insert(tx, session, parsePersistent(started), now)).event);
						// 这一轮的会话令牌：和这一轮的开始在同一个事务里签发（`./session-tokens.ts`）。
						issued = await issueSessionToken(tx, session, now);
					}
					return { session, events, queued: queue, issued };
				});
			let created: Awaited<ReturnType<typeof attempt>>;
			try {
				created = await attempt(false);
			} catch (error) {
				if (!violates(error, "sessions_one_running_per_project")) throw error;
				created = await attempt(true);
			}
			// 事务提交的这一步之后、释放链之前：别的请求对这个会话的写排在链上，到它们执行时这个回调早就调过了。
			if (!created.queued) started?.(id, 1);
			await this.#feed.publishCommitted(id, created.events);
			const { issued, ...result } = created;
			return issued === undefined ? result : { ...result, token: issued.token };
		});
	}

	/**
	 * 一个会话开始新的一轮：先看项目里有没有别的会话在做或在排队，在**一个事务里**（锁住这个会话那一行）：
	 * - 空闲的会话：项目里没有别的会话在做（`running`）、也没有排队的（`queued`，排队的先来）时，`idle` → `running`、轮次
	 *   加一、写 `user`（用户的话）和 `turn_started`，结果是 `started`；否则 `idle` → `queued`、记下 `queued_at`、只写 `user`，
	 *   结果是 `queued`（#544：同一个项目同一时刻只跑一轮，其余排队）。两个并发的请求撞上唯一约束
	 *   （`sessions_one_running_per_project`），输的那个排队。
	 * - 已经在做、排队、结束的会话：什么也没有改，结果是 `refused` 和当时的状态。在做时的发话是插话，见 {@link steer}。
	 * 要么这一轮完整地开始了（或完整地排上了队），要么什么都没有变。两个并发的请求对同一个会话只有一个成功。
	 */
	async beginTurn(
		sessionId: string,
		project: ProjectId,
		user: SessionEventBody,
		started?: (sessionId: string, turn: number) => void,
	): Promise<
		| {
				outcome: "started";
				turn: number;
				events: PersistedSessionEvent[];
				/** 这一轮的会话令牌的原值（会话有发起人的用户时才有）：只交给 `commandEnv`。 */
				token?: string;
		  }
		| { outcome: "queued"; events: PersistedSessionEvent[] }
		| { outcome: "refused"; status: SessionStatus }
		/** 会话没有发起人的用户（建于登录之前）：签发不了这一轮的令牌，什么也没有写。 */
		| { outcome: "no_author" }
	> {
		return this.#feed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const attempt = (forceQueue: boolean) =>
				this.deps.db.transaction(async (tx) => {
					const session = await lockSession(tx, sessionId);
					if (session.status !== "idle") {
						return { outcome: "refused" as const, status: session.status };
					}
					// 没有发起人的用户的会话不开始新的一轮（也不排队：排队的轮到它时同样签发不了令牌）：**在这个事务里、锁住会话那一行之后**
					// 判断，不靠调用方事先读到的状态——调用方读到的「排队中」可能已经过期（并发的停止刚把它撤回空闲），
					// 事先的检查会因此跳过，这里照常开始一轮，签发不了令牌（#547 审查）。
					if (session.createdByUserId === null) return { outcome: "no_author" as const };
					const touched = sql`greatest(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)`;
					if (forceQueue || (await occupied(tx, project, sessionId))) {
						const [row] = await tx
							.update(sessions)
							.set({ status: "queued", queuedAt: now, lastActivityAt: touched })
							.where(eq(sessions.id, sessionId))
							.returning();
						const queued = (await this.#insert(tx, row as SessionRow, parsePersistent(user), now))
							.event;
						return { outcome: "queued" as const, events: [queued] };
					}
					const [row] = await tx
						.update(sessions)
						.set({
							status: "running",
							currentTurn: sql`${sessions.currentTurn} + 1`,
							lastActivityAt: touched,
						})
						.where(eq(sessions.id, sessionId))
						.returning();
					const running = row as SessionRow;
					const started = { type: "turn_started" as const, turn: running.currentTurn };
					const events = [
						(await this.#insert(tx, running, parsePersistent(user), now)).event,
						(await this.#insert(tx, running, parsePersistent(started), now)).event,
					];
					// 这一轮的会话令牌：和这一轮的开始在同一个事务里签发，同时吊销上一枚（`./session-tokens.ts`）。
					const issued = await issueSessionToken(tx, running, now);
					return { outcome: "started" as const, turn: running.currentTurn, events, issued };
				});
			let begun: Awaited<ReturnType<typeof attempt>>;
			try {
				begun = await attempt(false);
			} catch (error) {
				if (!violates(error, "sessions_one_running_per_project")) throw error;
				begun = await attempt(true);
			}
			// 事务提交的这一步之后、释放链之前（见 createWithTurn）：会话刚变成在做，调用方在这里设上「插话等 202」的门。
			if (begun.outcome === "started") started?.(sessionId, begun.turn);
			if (begun.outcome === "started" || begun.outcome === "queued") {
				await this.#feed.publishCommitted(sessionId, begun.events);
			}
			if (begun.outcome !== "started") return begun;
			const { issued, ...result } = begun;
			this.#tokensRevoked(issued?.revoked ?? []);
			return issued === undefined ? result : { ...result, token: issued.token };
		});
	}

	/**
	 * 在做的会话里用户插话：写 `user_message`（`steer` 为 true），在**一个事务里**核对会话此刻在做、没有话排在这一轮后面（不满足时什么也不写，
	 * 返回当时的状态，调用方重新判断）。返回这一轮的轮次和写下的事件。
	 */
	async steer(
		sessionId: string,
		user: SessionEventBody,
	): Promise<
		| { steered: true; turn: number; event: PersistedSessionEvent }
		| { steered: false; status: SessionStatus }
	> {
		return this.#feed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const result = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				// 在做、但已经有话排在这一轮后面（正在停止，{@link queueBehind}）的会话也不收插话：那句排着的话是下一轮要交给助手服务的，
				// 插话写在它后面的话，下一轮取到的就是插话。
				if (session.status !== "running" || session.queuedAt !== null)
					return { steered: false as const, status: session.status };
				const { event } = await this.#insert(tx, session, parsePersistent(user), now);
				return { steered: true as const, turn: effectiveTurn(session), event };
			});
			if (result.steered) await this.#feed.publishCommitted(sessionId, [result.event]);
			return result;
		});
	}

	/**
	 * 在做的会话**正在停止**（控制面发出了中止、这一轮的结局还没有写下）时用户又说了话：不是插话，是新的一轮的开头，排在这一轮后面
	 * （协议「停止一轮」的控制面一侧）。在**一个事务里**核对会话此刻在做、还没有排在后面的话，写 `user_message`（`steer` 为 false）、
	 * 记下排队时间（按说话的时刻排，不插队：项目里前面已经有别的会话在排，它就排在它们后面）；会话仍是在做，这一轮的结局写下时改成
	 * 排队中（保留排队时间，{@link SessionStore.append}）、由排队开始它。不在做时什么也不写，返回当时的状态；已经有话排在后面时返回
	 * `already`（排队中再说话 409）。
	 */
	async queueBehind(
		sessionId: string,
		user: SessionEventBody,
	): Promise<
		| { queued: true; event: PersistedSessionEvent }
		| { queued: false; status: SessionStatus; already: boolean; noAuthor?: true }
	> {
		return this.#feed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const result = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				if (session.status !== "running") {
					return { queued: false as const, status: session.status, already: false };
				}
				// 这句话是下一轮的开头，轮到它时要签发令牌：没有发起人的用户的会话不能再开始新的一轮（同 {@link beginTurn}，在事务里判断）。
				if (session.createdByUserId === null) {
					return {
						queued: false as const,
						status: session.status,
						already: false,
						noAuthor: true as const,
					};
				}
				if (session.queuedAt !== null) {
					return { queued: false as const, status: session.status, already: true };
				}
				const [row] = await tx
					.update(sessions)
					.set({
						queuedAt: now,
						lastActivityAt: sql`greatest(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)`,
					})
					.where(eq(sessions.id, sessionId))
					.returning();
				const { event } = await this.#insert(tx, row as SessionRow, parsePersistent(user), now);
				return { queued: true as const, event };
			});
			if (result.queued) await this.#feed.publishCommitted(sessionId, [result.event]);
			return result;
		});
	}

	/**
	 * 控制面为一句没有送到的插话写 `steer_dropped`（插话命令回 409、超时、连不上、5xx）：**这一轮已经有 `turn_end` 的不写**
	 * （那时控制面补结局已经为没有确认送到的插话各写过，助手服务带回结局的话它自己写过；`steer_dropped` 都在 `turn_end` 前面，
	 * 不能落在它后面、更不能落进下一轮）；这句话已经有 `steer_dropped` 的也不再写。核对和写在一个事务里。返回写下的事件，没写返回 undefined。
	 */
	async appendSteerDropped(
		sessionId: string,
		turn: number,
		messageId: string,
		message: string,
	): Promise<PersistedSessionEvent | undefined> {
		return this.#feed.serial(sessionId, async () => {
			const stored = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				const [ended] = await tx
					.select({ seq: sessionEvents.seq })
					.from(sessionEvents)
					.where(
						and(
							eq(sessionEvents.sessionId, sessionId),
							sql`${sessionEvents.type} = 'turn_end'`,
							sql`${sessionEvents.payload}->>'turn' = ${String(turn)}`,
						),
					)
					.limit(1);
				if (ended) return undefined;
				const [dropped] = await tx
					.select({ seq: sessionEvents.seq })
					.from(sessionEvents)
					.where(
						and(
							eq(sessionEvents.sessionId, sessionId),
							sql`${sessionEvents.type} = 'notice'`,
							sql`${sessionEvents.payload}->>'kind' = 'steer_dropped'`,
							sql`${sessionEvents.payload}->>'message_id' = ${messageId}`,
						),
					)
					.limit(1);
				if (dropped) return undefined;
				const body = {
					type: "notice" as const,
					kind: "steer_dropped" as const,
					message,
					message_id: messageId,
				};
				return (await this.#insert(tx, session, parsePersistent(body), this.deps.clock.now()))
					.event;
			});
			if (stored) await this.#feed.publishCommitted(sessionId, [stored]);
			return stored;
		});
	}

	/**
	 * 排队中的会话轮到它了：项目里没有会话在做时，把排队时间最早的那个会话改成在做（`queued` → `running`、轮次加一、
	 * 写 `turn_started`，一个事务），返回它、这一轮的轮次和它排队时说的那句话（要交给助手服务的）。没有排队的、或者项目里
	 * 有会话在做（撞上唯一约束）时为 undefined。重复调用无害：谁先开始、谁在做，都是数据库说了算。
	 */
	async promoteNext(
		project: ProjectId,
		held: (sessionId: string) => boolean = () => false,
		started?: (sessionId: string, turn: number) => void,
	): Promise<
		| {
				session: SessionRow;
				turn: number;
				message: {
					message_id: string;
					text: string;
					author: string;
					author_user_id: string | null;
				};
				/** 这一轮的会话令牌的原值：会话没有发起人的用户（建于登录之前）时没有，这一轮交不出去，调用方让它失败。 */
				token?: string;
		  }
		| undefined
	> {
		for (let tries = 0; tries < 5; tries++) {
			const candidates = await this.deps.db
				.select({ id: sessions.id })
				.from(sessions)
				.where(and(eq(sessions.projectId, project), eq(sessions.status, "queued")))
				.orderBy(asc(sessions.queuedAt), asc(sessions.id))
				.limit(PROMOTE_CANDIDATES);
			// 不开始 `held` 的会话（正在结束的）：跳过它们，排在后面的会话照常开始。
			const next = candidates.find((candidate) => !held(candidate.id));
			if (!next) return undefined;
			const promoted = await this.#feed.serial(next.id, async () => {
				// 排到链上的这段时间里这个会话被记成「正在结束」了：不开始它，换下一个。
				if (held(next.id)) return undefined;
				const now = this.deps.clock.now();
				let result:
					| {
							session: SessionRow;
							event: PersistedSessionEvent;
							issued: Awaited<ReturnType<typeof issueSessionToken>>;
					  }
					| undefined;
				try {
					result = await this.deps.db.transaction(async (tx) => {
						const session = await lockSession(tx, next.id);
						// 排队的这一个在这之间被停止或结束了：换下一个。
						if (session.status !== "queued") return undefined;
						const [row] = await tx
							.update(sessions)
							.set({
								status: "running",
								queuedAt: null,
								currentTurn: sql`${sessions.currentTurn} + 1`,
								lastActivityAt: sql`greatest(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)`,
							})
							.where(eq(sessions.id, next.id))
							.returning();
						const running = row as SessionRow;
						const started = { type: "turn_started" as const, turn: running.currentTurn };
						const event = (await this.#insert(tx, running, parsePersistent(started), now)).event;
						// 这一轮的会话令牌：和这一轮的开始在同一个事务里签发，同时吊销上一枚（`./session-tokens.ts`）。
						return { session: running, event, issued: await issueSessionToken(tx, running, now) };
					});
				} catch (error) {
					// 项目里别的会话已经在做了：位置不是空的，什么也不做。
					if (violates(error, "sessions_one_running_per_project")) return "occupied" as const;
					throw error;
				}
				if (!result) return undefined;
				// 会话刚变成在做、释放链之前：调用方在这里设上「插话等 202」的门（见 createWithTurn）。
				started?.(next.id, result.session.currentTurn);
				await this.#feed.publishCommitted(next.id, [result.event]);
				this.#tokensRevoked(result.issued?.revoked ?? []);
				return result;
			});
			if (promoted === "occupied") return undefined;
			if (!promoted) continue;
			const message = await this.lastUserMessage(promoted.session.id);
			if (!message) {
				// 排队的会话没有用户的话（库里被改过）：不该有。这一轮没有东西可交，按失败结束，让下一个有机会。
				await this.append(promoted.session.id, {
					type: "turn_end",
					turn: promoted.session.currentTurn,
					outcome: "failed",
					reason: "排队的会话里找不到它说的那句话，这一轮没有开始",
					steps: 0,
					model_calls: 0,
					duration_ms: 0,
				});
				continue;
			}
			return {
				session: promoted.session,
				turn: promoted.session.currentTurn,
				message,
				...(promoted.issued && { token: promoted.issued.token }),
			};
		}
		return undefined;
	}

	/**
	 * 把会话排着的那句话移出队列（停止、结束会话）：排队中的会话回到空闲（`queued` → `idle`、清掉 `queued_at`）；停止途中说了话、
	 * 排在这一轮后面的在做的会话（`running`，有 `queued_at`）仍是在做，只清掉 `queued_at`、这一轮结束后回到空闲。给排队时说的那句话写一条
	 * `queue_cancelled` 的提示（带这句话的 `message_id`），一个事务。没有话排着时什么也不改，返回当时的状态。
	 */
	async cancelQueued(
		sessionId: string,
	): Promise<
		{ cancelled: true; event: PersistedSessionEvent } | { cancelled: false; status: SessionStatus }
	> {
		return this.#feed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const result = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				// 有排队时间的才有话排着：排队中的（`queued`），和停止途中说了话、排在这一轮后面的在做的会话（`running`，这一轮照常
				// 停下去，这句话不再排在后面）。
				if (session.queuedAt === null) {
					return { cancelled: false as const, status: session.status };
				}
				const [row] = await tx
					.update(sessions)
					.set({ status: session.status === "queued" ? "idle" : session.status, queuedAt: null })
					.where(eq(sessions.id, sessionId))
					.returning();
				const [said] = await tx
					.select({ payload: sessionEvents.payload })
					.from(sessionEvents)
					.where(
						and(
							eq(sessionEvents.sessionId, sessionId),
							sql`${sessionEvents.type} = 'user_message'`,
						),
					)
					.orderBy(desc(sessionEvents.seq))
					.limit(1);
				const messageId = said?.payload.message_id;
				const notice: SessionEventBody = {
					type: "notice",
					kind: "queue_cancelled",
					message: "这句话排队时被取消了，没有交给助手",
					...(typeof messageId === "string" ? { message_id: messageId } : {}),
				};
				const { event } = await this.#insert(tx, row as SessionRow, parsePersistent(notice), now);
				return { cancelled: true as const, event };
			});
			if (result.cancelled) await this.#feed.publishCommitted(sessionId, [result.event]);
			return result;
		});
	}

	/**
	 * 结束会话：`idle` 或 `queued` → `ended`（清掉 `queued_at`）、写 `session_ended`（`by` 是结束它的人的昵称），一个事务。
	 * 已经结束的什么也不写（`already`）；还在做（`running`）的不能结束，要先停止（返回 `running`）。
	 */
	async end(
		sessionId: string,
		by: string,
	): Promise<
		{ ended: true; event: PersistedSessionEvent } | { ended: false; status: "ended" | "running" }
	> {
		return this.#feed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const result = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				if (session.status === "ended") return { ended: false as const, status: "ended" as const };
				if (session.status === "running")
					return { ended: false as const, status: "running" as const };
				const [row] = await tx
					.update(sessions)
					.set({ status: "ended", queuedAt: null })
					.where(eq(sessions.id, sessionId))
					.returning();
				// 还没处理的待批准的操作失效（#496）：结束之后不能再批准；每一条记一条 `operation` 事件（在 `session_ended` 之前），
				// 订阅的一方和重连补发都看得到。已经在执行的照常做完。和批准、拒绝互斥：它们也先锁这一行。
				const expired = await tx
					.update(pendingOperations)
					.set({ status: "expired", outcome: "会话结束时还没有人处理" })
					.where(
						and(
							eq(pendingOperations.sessionId, sessionId),
							eq(pendingOperations.status, "pending"),
						),
					)
					.returning();
				const events: PersistedSessionEvent[] = [];
				for (const op of expired.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
					const inserted = await this.#insert(
						tx,
						row as SessionRow,
						parsePersistent({
							type: "operation",
							turn: effectiveTurn(row as SessionRow),
							operation_id: op.id,
							kind: op.kind,
							status: op.status,
							method: op.method,
							path: op.path,
							result_status: op.resultStatus,
							outcome: op.outcome,
						}),
						now,
					);
					events.push(inserted.event);
				}
				const { event } = await this.#insert(
					tx,
					row as SessionRow,
					parsePersistent({ type: "session_ended", by }),
					now,
				);
				events.push(event);
				// 会话结束：它的令牌同一个事务里吊销（一轮结束时已经吊销过的，这里没有有效的可吊销；重复无害）。
				const revoked = await revokeSessionTokens(tx, sessionId, now);
				return { ended: true as const, event, events, revoked };
			});
			if (result.ended) {
				await this.#feed.publishCommitted(sessionId, result.events);
				this.#tokensRevoked(result.revoked);
			}
			return result;
		});
	}

	/**
	 * 改会话的勾选（#495，整份替换）：先核对并锁住勾选的东西（{@link lockGrantTargets}，找不到的抛 `GrantTargetsNotFoundError`），
	 * 最后锁会话那一行（和结束会话 {@link end} 锁同一行，互斥：结束之后不能再改，结束那一刻的勾选就是表里最后的样子），
	 * 已结束的返回 `ended`，什么都不改。会话不存在抛 {@link SessionNotFoundError}。不写会话事件。
	 */
	async replaceGrants(
		session: Pick<SessionRow, "id" | "projectId">,
		grants: SessionGrants,
	): Promise<"replaced" | "ended"> {
		return this.deps.db.transaction(async (tx) => {
			await lockGrantTargets(tx, session.projectId, grants);
			const locked = await lockSession(tx, session.id);
			if (locked.status === "ended") return "ended" as const;
			await writeGrants(tx, locked, grants);
			return "replaced" as const;
		});
	}

	/**
	 * 勾上或去掉会话勾选里的一项（#495，单项增减）：只改这一项，别的不动，两处同时各改各的不会互相覆盖。锁的先后和整份替换
	 * （{@link replaceGrants}）一样：勾上时先核对并锁住那样东西（{@link lockGrantTargets}，找不到的抛 `GrantTargetsNotFoundError`），
	 * 最后锁会话那一行（和结束会话互斥）；去掉时不核对那样东西（它可能已经删掉了，撤销总是做得成），只锁会话那一行。
	 * 已经是那样的照样成功（幂等）。已结束的返回 `ended`，什么都不改。会话不存在抛 {@link SessionNotFoundError}。
	 */
	async changeGrant(
		session: Pick<SessionRow, "id" | "projectId">,
		change: GrantChange,
	): Promise<"changed" | "ended" | "limit"> {
		return this.deps.db.transaction(async (tx) => {
			if (change.add) {
				await lockGrantTargets(tx, session.projectId, grantsWith(change.kind, change.item));
			}
			const locked = await lockSession(tx, session.id);
			if (locked.status === "ended") return "ended" as const;
			// 上限是每个会话每一类最多 SESSION_GRANTS_MAX 项（和整份替换的请求体校验同一个数）：在会话锁里数已存的条数，
			// 已经勾上的这一项照样幂等成功，去掉总是成功。
			if (change.add && (await grantWouldExceedLimit(tx, locked.id, change))) {
				return "limit" as const;
			}
			await writeGrantChange(tx, locked, change);
			return "changed" as const;
		});
	}

	/** 删除一个会话和它的事件。 */
	async delete(sessionId: string): Promise<void> {
		await this.deps.db.delete(sessions).where(eq(sessions.id, sessionId));
		this.#feed.liveStates.clear(sessionId);
	}

	/**
	 * 建会话时助手服务没接住第一轮：不留下会话——**但只在会话没有被碰过时才删**，核对和删在锁着会话那一行的同一个事务里：
	 * 会话是空闲（失败的这一轮已经有结局）、没有话排着、这一轮是它的第一轮、事件里只有最初的一句话（没有别人又说的话）、
	 * 最后一条事件就是这一轮的 `turn_end`，**而且事件里只有控制面自己写的那几种（用户的话、`turn_started`、`turn_end`）**：这一轮里
	 * 有一条来自助手服务的事件（助手的消息、工具调用……）就是助手服务其实收下了这一轮、做了事，工作区里的改动留着，会话记录不能没。
	 * 助手服务带回的 `turn_end` 和控制面补的长得一样，分不出来，由调用方判断（{@link SessionService}：结局是助手服务带回的就不调用）。
	 * 等结局的那段时间（最长一个期限）会话是在做的、列表里看得见，别人对它说的话回了 200、排在后面，结局写下之后这句话已经被开始
	 * （会话在做第 2 轮）：这时删掉会话，说过的话没了，还会空出项目的位置、让助手服务那边同一个项目有两轮同时在做。不满足就留下
	 * （它带着一条失败的第一轮，照常能用）。会话已经不在时返回 false。返回有没有删。
	 */
	async deleteUntouched(sessionId: string, failedTurn: number): Promise<boolean> {
		return this.#feed.serial(sessionId, async () => {
			return this.deps.db
				.transaction(async (tx) => {
					const session = await lockSession(tx, sessionId);
					// `queuedAt !== null`：库里的约束 `sessions_queued_at` 已经保证空闲的会话没有排队时间，这里只是防御，
					// 没有用例能让它红（变异检查里的等价变异）。
					if (
						session.status !== "idle" ||
						session.queuedAt !== null ||
						session.currentTurn !== failedTurn
					) {
						return false;
					}
					const events = await tx
						.select({
							seq: sessionEvents.seq,
							type: sessionEvents.type,
							payload: sessionEvents.payload,
						})
						.from(sessionEvents)
						.where(eq(sessionEvents.sessionId, sessionId))
						.orderBy(desc(sessionEvents.seq));
					const last = events[0];
					const lastTurnEnd =
						last?.type === "turn_end" && (last.payload as { turn?: number }).turn === failedTurn;
					const said = events.filter((event) => event.type === "user_message").length;
					if (!lastTurnEnd || said !== 1) return false;
					// 只有控制面自己写的那几种：别的（助手服务的事件、提示、平台记录）都算碰过。
					if (events.some((event) => !CONTROL_PLANE_ONLY_EVENTS.has(event.type))) return false;
					await tx.delete(sessions).where(eq(sessions.id, sessionId));
					return true;
				})
				.then((deleted) => {
					if (deleted) this.#feed.liveStates.clear(sessionId);
					return deleted;
				})
				.catch((error: unknown) => {
					// 会话已经不在了（别处删了）：没有什么可删的。
					if (error instanceof SessionNotFoundError) return false;
					throw error;
				});
		});
	}

	/**
	 * 记一条持久事件，返回落库后的事件（带 `seq`、`at`）并发布给订阅这个会话的连接。序号在会话内严格递增、不重复：
	 * 在同一个事务里锁住会话那一行再取下一个，并发写同一个会话的几条事件依次执行。落库的同时更新会话的
	 * `last_activity_at`（用控制面的时钟，不倒退）。发布在事务提交之后：订阅的一方收到时，库里一定读得到它。
	 * `at` 是事件**产生**的时间，不是落库的时间：助手服务产生的事件传它盖的时间（`AssistantStreamRecord.at`），
	 * 控制面自己产生的不传，用控制面的时钟（#538 的约定）；它只是事件上的时间，**不影响** `last_activity_at`。
	 * 一轮结束（`turn_end`）时：这一轮是会话此刻在做的那一轮，会话回到空闲（`running` → `idle`），和这条事件在同一个
	 * 事务里（页面看到一轮结束时，接着发的话一定能开始新的一轮）；不是此刻在做的那一轮（迟到的、重复的）不动状态。
	 * **同一轮的 `turn_end` 只记一条**：这一轮已经有 `turn_end` 时（比如停止时控制面先补了一条，助手服务的结局晚到），
	 * 后到的不记、不发布，返回已有的那条；但**去重不吞状态转换**：会话还在做这一轮（状态和事件不一致）时，照样改回空闲。
	 * **同一个会话的「落库加发布」在进程内依次执行**（{@link SessionFeed.serial}）：发布的顺序等于提交的顺序，
	 * 事件流的实时阶段看到的序号一定是递增的。
	 * 事件的内容要过 `@sfly/schema` 的 `SessionEventBody`；不持久的类型不能用它记（用 {@link publish}）。
	 */
	async append(
		sessionId: string,
		body: SessionEventBody,
		at: Date = this.deps.clock.now(),
	): Promise<PersistedSessionEvent> {
		const parsed = parsePersistent(body);
		return this.#feed.serial(sessionId, async () => {
			const stored = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				return this.#insert(tx, session, parsed, at);
			});
			if (!stored.duplicate) await this.#feed.publishCommitted(sessionId, [stored.event]);
			this.#tokensRevoked(stored.revoked);
			if (stored.endedTurn) {
				this.#steerSeen.delete(sessionId);
				this.#turnEnded(stored.project, sessionId);
			}
			return stored.event;
		});
	}

	/**
	 * 助手服务发来的持久事件：落库之前核对**会话存在、在做、`turn` 是会话此刻在做的那一轮**，核对和落库在同一个事务里；
	 * 不符合的不记、不发布、不改状态，返回为什么（调用方记日志）。上一轮迟到的事件（停止之后助手服务才发来）、空闲或
	 * 已结束的会话收到的事件都是这样丢掉的。
	 *
	 * **`source`（#545）是这条事件在助手服务里的位置（纪元和纪元内的序号）**：写进 `assistant_epoch`、`assistant_seq`。重连后助手服务补发
	 * 已经收过的事件时，同一个位置的事件已经在库里，**什么也不写、不发布**，返回 `duplicate`——这一步在核对会话在不在做**之前**
	 * （重复的事件不该因为这一轮已经结束就被当成「迟到的」记一条日志）；两条并发写同一个位置时唯一索引兜底，输的同样返回 `duplicate`。
	 */
	async appendFromAssistant(
		sessionId: string,
		turn: number,
		body: SessionEventBody,
		at: Date,
		source?: AssistantSource,
	): Promise<{ stored: PersistedSessionEvent } | { dropped: DropReason } | { duplicate: true }> {
		// 第二道打码（第一道在助手服务）：事件里出现的会话令牌，按令牌的格式在落库之前换成掩码（`./session-tokens.ts`）。
		const parsed = parsePersistent(maskSessionTokens(body));
		return this.#feed.serial(sessionId, async () => {
			let result: { dropped: DropReason } | { duplicate: true } | { stored: Inserted };
			try {
				result = await this.deps.db.transaction(async (tx) => {
					const [session] = await tx
						.select()
						.from(sessions)
						.where(eq(sessions.id, sessionId))
						.for("no key update");
					if (!session) return { dropped: "unknown_session" as const };
					if (source !== undefined) {
						const [existing] = await tx
							.select({ seq: sessionEvents.seq })
							.from(sessionEvents)
							.where(
								and(
									eq(sessionEvents.assistantEpoch, source.epoch),
									eq(sessionEvents.assistantSeq, source.seq),
								),
							)
							.limit(1);
						if (existing) return { duplicate: true as const };
					}
					const dropped = dropReason(session, turn);
					if (dropped !== undefined) return { dropped };
					return { stored: await this.#insert(tx, session, parsed, at, source) };
				});
			} catch (error) {
				if (source !== undefined && violates(error, "session_events_assistant_source_idx")) {
					return { duplicate: true as const };
				}
				throw error;
			}
			if ("dropped" in result) return { dropped: result.dropped };
			if ("duplicate" in result) return { duplicate: true as const };
			if (!result.stored.duplicate)
				await this.#feed.publishCommitted(sessionId, [result.stored.event]);
			this.#tokensRevoked(result.stored.revoked);
			if (result.stored.endedTurn) {
				this.#steerSeen.delete(sessionId);
				this.#turnEnded(result.stored.project, sessionId);
			}
			return { stored: result.stored.event };
		});
	}

	/** 助手服务发来的不持久事件（增量、思考、工具输出……）：同样核对会话在做、轮次对，对才发布；排在这个会话的链上。 */
	async publishFromAssistant(
		sessionId: string,
		turn: number,
		body: SessionEventBody,
	): Promise<{ published: true } | { dropped: DropReason }> {
		if (isPersistedType(body.type)) {
			throw new Error(`会话事件 ${body.type} 是持久的，要落库（用 appendFromAssistant）`);
		}
		// 第二道打码：同 `appendFromAssistant`（实时推给页面的增量也一样；令牌被拆在两条增量里的由第一道处理）。
		const parsed = SessionEventBody.parse(maskSessionTokens(body)) as SessionEvent;
		return this.#feed.serial(sessionId, async () => {
			const [session] = await this.deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.id, sessionId));
			const dropped = session ? dropReason(session, turn) : "unknown_session";
			if (dropped !== undefined) return { dropped };
			if (parsed.type === "steer_queue") this.#trackSteerQueue(sessionId, turn, parsed);
			// 快照累积的是通过了上面的校验、还没有打码的原文（逐条打码认不出被拆在两条增量里的令牌，见 `./live-state.ts`）；
			// 推给订阅者的是打过码的。
			this.#feed.emit(
				sessionId,
				parsed,
				body.type === "assistant_delta" || body.type === "tool_output" ? body.text : undefined,
			);
			return { published: true as const };
		});
	}

	/** 记下一份 `steer_queue`：里面的都算「出现过」，出现过又不在这一份里的算「确认送到」。 */
	#trackSteerQueue(sessionId: string, turn: number, event: SessionEvent): void {
		if (event.type !== "steer_queue") return;
		let seen = this.#steerSeen.get(sessionId);
		if (!seen || seen.turn !== turn) {
			seen = { turn, listed: new Set(), delivered: new Set() };
			this.#steerSeen.set(sessionId, seen);
		}
		const now = new Set(event.messages.map((m) => m.message_id));
		for (const id of seen.listed) if (!now.has(id)) seen.delivered.add(id);
		for (const id of now) seen.listed.add(id);
	}

	/**
	 * 控制面自己补一轮的结局（助手服务没有回话、停止等不到结局、兜底、这一轮没有交到助手服务手上）：和一般的 {@link append}
	 * 一样写这条 `turn_end`，**之前**先为这一轮里没有确认送到、也还没有 `steer_dropped` 的每一句插话各写一条 `steer_dropped`
	 * （`message` 写「没有确认送到」），全部在一个事务里。助手服务的结局晚到时这一轮已经结束，它的 `steer_dropped` 和 `turn_end`
	 * 被丢掉，所以每句插话要么确认送到、要么恰有控制面或助手服务写的 `steer_dropped`（协议的不变式）。「这一轮里的插话」是这一轮
	 * `turn_started` 之后写的 `user_message`（`steer` 为 true）；这一轮已经有 `turn_end` 的（重复）不补。
	 */
	async appendTurnEnd(
		sessionId: string,
		body: SessionEventBody,
		at: Date = this.deps.clock.now(),
	): Promise<PersistedSessionEvent> {
		const parsed = parsePersistent(body);
		if (parsed.type !== "turn_end") throw new Error("appendTurnEnd 只记 turn_end");
		const turn = parsed.turn;
		return this.#feed.serial(sessionId, async () => {
			const stored = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				const drops: Inserted[] = [];
				for (const message of await this.#unconfirmedSteers(tx, session, turn)) {
					const dropped = {
						type: "notice" as const,
						kind: "steer_dropped" as const,
						message: `这句插话没有确认送到（这一轮由控制面结束，助手服务没有带回结局）：「${clip(message.text)}」，需要的话再说一次`,
						message_id: message.message_id,
					};
					drops.push(await this.#insert(tx, session, parsePersistent(dropped), at));
				}
				return { drops, end: await this.#insert(tx, session, parsed, at) };
			});
			for (const drop of stored.drops) await this.#feed.publishCommitted(sessionId, [drop.event]);
			if (!stored.end.duplicate) await this.#feed.publishCommitted(sessionId, [stored.end.event]);
			this.#tokensRevoked(stored.end.revoked);
			if (stored.end.endedTurn) {
				// 只有写的是**当前这一轮**的结局才清「确认送到」的记录：更早一轮的重复结局（比如第 t 轮的 `prompt` 超时时第 t+1 轮已经
				// 开始）不动当前这一轮的。
				this.#steerSeen.delete(sessionId);
				this.#turnEnded(stored.end.project, sessionId);
			}
			return stored.end.event;
		});
	}

	/** 这一轮里还没有确认送到、也还没有 `steer_dropped` 的插话（按说的先后）；这一轮已经有 `turn_end` 时没有。 */
	async #unconfirmedSteers(
		tx: Tx,
		session: SessionRow,
		turn: number,
	): Promise<Array<{ message_id: string; text: string }>> {
		const [ended] = await tx
			.select({ seq: sessionEvents.seq })
			.from(sessionEvents)
			.where(
				and(
					eq(sessionEvents.sessionId, session.id),
					sql`${sessionEvents.type} = 'turn_end'`,
					sql`${sessionEvents.payload}->>'turn' = ${String(turn)}`,
				),
			)
			.limit(1);
		if (ended) return [];
		const [started] = await tx
			.select({ seq: sessionEvents.seq })
			.from(sessionEvents)
			.where(
				and(
					eq(sessionEvents.sessionId, session.id),
					sql`${sessionEvents.type} = 'turn_started'`,
					sql`${sessionEvents.payload}->>'turn' = ${String(turn)}`,
				),
			)
			.limit(1);
		const rows = await tx
			.select()
			.from(sessionEvents)
			.where(
				and(
					eq(sessionEvents.sessionId, session.id),
					gt(sessionEvents.seq, started?.seq ?? 0),
					or(
						and(
							sql`${sessionEvents.type} = 'user_message'`,
							sql`${sessionEvents.payload}->>'steer' = 'true'`,
						),
						and(
							sql`${sessionEvents.type} = 'notice'`,
							sql`${sessionEvents.payload}->>'kind' = 'steer_dropped'`,
						),
					),
				),
			)
			.orderBy(asc(sessionEvents.seq));
		const seen = this.#steerSeen.get(session.id);
		const delivered = seen?.turn === turn ? seen.delivered : new Set<string>();
		const dropped = new Set<string>();
		const steers: Array<{ message_id: string; text: string }> = [];
		for (const row of rows) {
			const payload = row.payload as { message_id?: string; text?: string };
			if (row.type === "notice" && payload.message_id) dropped.add(payload.message_id);
			if (row.type === "user_message" && payload.message_id) {
				steers.push({ message_id: payload.message_id, text: payload.text ?? "" });
			}
		}
		return steers.filter((m) => !dropped.has(m.message_id) && !delivered.has(m.message_id));
	}

	/**
	 * 在调用方的事务里给会话记一条平台记录：助手用会话令牌触发了运行、保存了场景版本（#547）。`turn` 是会话最近的一轮
	 * （`current_turn`）：会话在做时就是正在做的那一轮；空闲时记在最近一轮的结局之后；从没开始过一轮的（`current_turn` 为 0，
	 * 产品里造不出带令牌的这种会话）按第 1 轮。已结束的会话，它的令牌无效，到不了这里。
	 *
	 * **调用方的事务里，这是最后一件事**：先做慢的（引擎的锁、场景那一行的锁、运行和版本的写入），最后才来这里——给会话那一行
	 * 加锁（`FOR NO KEY UPDATE`）、在锁下分配序号、写记录，然后立即提交。这是这条路径上最后拿的一把数据库锁，占着它的时间是毫秒级，
	 * 别的会话的事件、同一个会话的助手事件都不被拖住。**这里不等任何进程里的锁**：事务开着、拿着连接的时候不去排会话的链。
	 * 返回的事件在事务提交之后交给 {@link announce}。
	 */
	async recordPlatform(
		tx: Tx,
		sessionId: string,
		record:
			| { kind: "run"; run_id: string; scenario_name: string; secrets_withheld: boolean }
			| { kind: "scenario_version"; scenario_id: string; name: string; version: number },
	): Promise<PersistedSessionEvent> {
		const session = await lockSession(tx, sessionId);
		const parsed = parsePersistent({
			type: "platform",
			turn: effectiveTurn(session),
			...record,
		});
		return (await this.#insert(tx, session, parsed, this.deps.clock.now())).event;
	}

	/**
	 * 在调用方的事务里给会话记一条待批准的操作的变化（#496）：新建了（`pending`），或者状态变了。和 {@link recordPlatform} 一样，
	 * 这是调用方事务里最后一件事（锁会话那一行、分配序号）；提交之后交给 {@link announce}。会话已经结束的也记（执行中途会话结束了，
	 * 执行照常做完，结果照样留在时间线上）。
	 */
	async recordOperation(
		tx: Tx,
		sessionId: string,
		record: {
			operation_id: string;
			kind: ApprovableKind;
			status: PendingOperationStatus;
			method: string;
			path: string;
			result_status: number | null;
			outcome: string | null;
		},
	): Promise<PersistedSessionEvent> {
		const session = await lockSession(tx, sessionId);
		const parsed = parsePersistent({ type: "operation", turn: effectiveTurn(session), ...record });
		return (await this.#insert(tx, session, parsed, this.deps.clock.now())).event;
	}

	/**
	 * 把已经提交的平台记录推送给订阅这个会话的连接（{@link recordPlatform} 的收尾），在事务提交**之后**调用。排到这个会话的链上
	 * 推送，但**不等它**：调用方（引擎的锁里、请求的处理函数里）不被链上的事件拖住，推送在后台做。推送的顺序等于序号的顺序
	 * （{@link SessionFeed.#publishInOrder}），不论它和助手事件谁先提交、谁先排到链上。
	 * 推送失败只记日志，不抛出去：记录已经提交了，不能让它把已经提交的运行变成 500、挡住后面的派发；没有推出去的这一条，
	 * 下一条持久事件推送的时候会从库里补上（订阅的一方看到的序号仍然连续），重连的订阅从库里补发。
	 */
	announce(sessionId: string, event: PersistedSessionEvent): void {
		void this.#feed
			.serial(sessionId, () => this.#feed.publishCommitted(sessionId, [event]))
			.catch((error) => {
				this.deps.onError?.(
					`session ${sessionId}: platform record ${event.seq} not published:`,
					error,
				);
			});
	}

	/**
	 * 事务里记一条持久事件（会话那一行已经锁住）。`last_activity_at` 取控制面的时钟；`turn_end` 的规则见 {@link append}：
	 * 这一轮已经有 `turn_end` 时不再写，但此刻在做的正是这一轮的话照样改回空闲。
	 */
	async #insert(
		tx: Tx,
		session: SessionRow,
		parsed: SessionEventBody,
		at: Date,
		source?: AssistantSource,
	): Promise<Inserted> {
		const { type, ...payload } = parsed;
		const now = this.deps.clock.now();
		const touched = sql`greatest(${sessions.lastActivityAt}, ${now.toISOString()}::timestamptz)`;
		const endsCurrent =
			parsed.type === "turn_end" &&
			session.status === "running" &&
			parsed.turn === effectiveTurn(session);
		// 结束的是「此刻在做的那一轮」：会话回到空闲，`current_turn` 也抬到这一轮。在做、但一条 `turn_started` 都没有的
		// 旧数据（迁移回填成 0，`effectiveTurn` 当作第 1 轮）不抬的话，下一轮又是第 1 轮，那一轮真正的 `turn_end`
		// 会被当作第 1 轮的重复吞掉。
		// 这一轮正在停止时用户又说了话（排队时间有值）：会话改成排队中、保留排队时间，由排队开始它的下一轮；否则回到空闲。
		const endsTurn = {
			status: (session.queuedAt !== null ? "queued" : "idle") as "queued" | "idle",
			currentTurn: sql`greatest(${sessions.currentTurn}, ${parsed.type === "turn_end" ? parsed.turn : 0})`,
		};
		if (parsed.type === "turn_end") {
			const [existing] = await tx
				.select()
				.from(sessionEvents)
				.where(
					and(
						eq(sessionEvents.sessionId, session.id),
						sql`${sessionEvents.type} = 'turn_end'`,
						sql`${sessionEvents.payload}->>'turn' = ${String(parsed.turn)}`,
					),
				)
				.limit(1);
			if (existing) {
				let revoked: string[] = [];
				if (endsCurrent) {
					await tx.update(sessions).set(endsTurn).where(eq(sessions.id, session.id));
					revoked = await revokeSessionTokens(tx, session.id, now);
				}
				return {
					event: toEvent(existing),
					duplicate: true,
					endedTurn: endsCurrent,
					project: session.projectId,
					revoked,
				};
			}
		}
		const [last] = await tx
			.select({ seq: sql<number>`coalesce(max(${sessionEvents.seq}), 0)::int` })
			.from(sessionEvents)
			.where(eq(sessionEvents.sessionId, session.id));
		// 序号是在会话那一行的行锁下取的：提交的先后就是序号的先后。登记之后，这条事件的推送从指针算起。
		this.#feed.begin(session.id, (last?.seq ?? 0) + 1);
		const [row] = await tx
			.insert(sessionEvents)
			.values({
				sessionId: session.id,
				seq: (last?.seq ?? 0) + 1,
				type,
				payload,
				createdAt: at,
				assistantEpoch: source?.epoch ?? null,
				assistantSeq: source?.seq ?? null,
			})
			.returning();
		await tx
			.update(sessions)
			.set({ lastActivityAt: touched, ...(endsCurrent && endsTurn) })
			.where(eq(sessions.id, session.id));
		// 这一轮以任何结局结束（助手服务带回的，控制面自己补的）：这一轮的会话令牌同一个事务里吊销（`./session-tokens.ts`）。
		// 只在「此刻在做的那一轮」结束时：迟到的、重复的 `turn_end`（别的轮次）不动下一轮的令牌。
		const revoked = endsCurrent ? await revokeSessionTokens(tx, session.id, now) : [];
		return {
			event: toEvent(row as EventRow),
			duplicate: false,
			endedTurn: endsCurrent,
			project: session.projectId,
			revoked,
		};
	}

	/** 推送一条不持久的事件（文字增量、工具输出、思考、排队状态、快照）：不落库，没有 `seq`，不推进续传的位置。 */
	publish(sessionId: string, body: SessionEventBody): void {
		if (isPersistedType(body.type)) {
			throw new Error(`会话事件 ${body.type} 是持久的，要落库（用 append）`);
		}
		this.#feed.emit(sessionId, SessionEventBody.parse(body) as SessionEvent);
	}

	/**
	 * 实时推送一个会话的事件（`GET /sessions/:id/events`）：先订阅、再从库里补发，补发完接上实时的。
	 * 不重不漏、持久和不持久的先后、慢客户端的背压和缓冲上限见 {@link follow}。
	 * 返回取消订阅的函数；读库出错或缓冲溢出时调用 `onError`，之后不再推送。
	 */
	follow(
		sessionId: string,
		after: number,
		sink: FollowSink,
		onError: (error: unknown) => void,
	): () => void {
		// 这条连接的快照里来自库的那几项（状态、排队的位置和在等谁）：补发读完的那一批（不满一批，最后一次读）在链上顺便读一次。
		// **取自最后一次读库，不是第一次**：多批补发时中间这一轮可能结束了，第一批读库那一刻的状态到快照发出时已经过时；测试钉着
		// （session-snapshot.test.ts「快照的状态取自最后一次补发读库」）。
		//
		// **已知的边界（只影响排位，到下一次队列变化纠正）**：排位和在等谁（`queueState`）读的是这一次读库那一刻的库，而 `turn_queued` 由
		// `SessionService.#announceQueue` 在会话的链**外**读库、发布：队列变化的事务提交之后、这一次读库之前，新的 `turn_queued` 已经发布
		// 又进了缓冲时，缓冲先放、快照后放，快照带的排位可能比缓冲里的 `turn_queued` 旧（读库在提交之前）；页面停在旧排位，直到下一次队列变化。
		// 状态本身不受影响：状态变化（`turn_started`、`turn_end` ……）都是持久事件，在链上依次落库、发布。
		let base: SnapshotBase | undefined;
		return follow(
			{
				subscribe: (listener) => this.#feed.live.subscribe(sessionId, listener),
				// 补发读库排在这个会话的链上：读到的事件一定已经发布过，缓冲里排在它前面的增量才判断得了先后。
				read: (from, limit) =>
					this.#feed.serial(sessionId, async () => {
						const events = await this.after(sessionId, from, limit);
						// 在链上读：这一刻之前提交的状态变化都已经发布，读到的状态和补发读到的事件对得上；之后到的变化是持久事件
						// （`turn_started`、`turn_end` ……），经订阅进缓冲，先放、快照后放。
						if (events.length < limit) base = await this.#snapshotBase(sessionId);
						return events;
					}),
				snapshot: () => (base === undefined ? undefined : this.#snapshotEvent(sessionId, base)),
			},
			after,
			sink,
			onError,
		);
	}

	async #snapshotBase(sessionId: string): Promise<SnapshotBase | undefined> {
		const [row] = await this.deps.db.select().from(sessions).where(eq(sessions.id, sessionId));
		if (!row) return undefined;
		const queue = await this.queueState(row);
		return { status: row.status, position: queue.position, waitingFor: queue.waitingFor };
	}

	/**
	 * 给刚连上的事件流的快照（同步，补发读完、切到实时的那一刻生成）：来自库的状态和排位，加内存里的现场。会话不在做时
	 * （空闲、排队中、已结束）不带现场：内存里的现场只在一轮之内有意义，这一刻库里说没有在做的一轮，就不发过时的文字。
	 */
	#snapshotEvent(sessionId: string, base: SnapshotBase): SessionEvent {
		const live =
			base.status === "running"
				? this.#feed.liveStates.parts(sessionId)
				: { partial_text: "", running_tool: null, steer_queue: [] };
		// 整条快照再按令牌的格式过一遍（纵深）：`LiveStates.parts` 已经把文字打过码，这一道让以后新加进快照的字段（标题、昵称……）
		// 也不会漏会话令牌；没有令牌时 `maskSessionTokens` 原样返回同一个值。
		return maskSessionTokens({
			type: "snapshot",
			status: base.status,
			...live,
			waiting_for: base.waitingFor,
			queue_position: base.position,
		});
	}
}
