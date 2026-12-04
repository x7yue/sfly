import { randomUUID } from "node:crypto";
import {
	PERSISTED_SESSION_EVENT_TYPES,
	type PersistedSessionEvent,
	type SessionEventBody,
	type SessionGrants,
	type SessionStatus,
} from "@sfly/schema";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { pendingOperations, sessionEvents, sessions } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { SessionEvents } from "./session-events.js";
import {
	type GrantChange,
	grantsWith,
	grantWouldExceedLimit,
	lockGrantTargets,
	writeGrantChange,
	writeGrants,
} from "./session-grants.js";
import {
	CONTROL_PLANE_ONLY_EVENTS,
	DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS,
	effectiveTurn,
	isLockTimeout,
	lockSession,
	occupied,
	ProjectBusyError,
	parsePersistent,
	SessionNotFoundError,
	type SessionRow,
	violates,
} from "./session-rows.js";
import { titleOf } from "./session-title.js";
import { issueSessionToken, revokeSessionTokens } from "./session-tokens.js";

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
 *
 * 这里是会话状态的转移（建会话、开始一轮、插话、排队、停止撤队、结束、勾选、删除）；事件的记录和推送（`append` 系列、平台记录、
 * `follow`）在基类 `SessionEvents`（./session-events.ts），读查询在 `SessionQueries`（./session-queries.ts）。
 */
export class SessionStore extends SessionEvents {
	/** 这个会话在工作台上的工作区目录（#1134，ADR 0035）。 */
	workdirOf(session: { workdir: string | null }): string {
		return sessionWorkdir(session);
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
	/**
	 * 改「联调时可以使用项目密钥」，返回改之后的会话和有没有真的变（原来就是这个值时 `changed` 为 false）；会话不存在返回 undefined。
	 */
	async setUseProjectSecrets(
		id: string,
		value: boolean,
	): Promise<{ row: SessionRow; changed: boolean } | undefined> {
		return this.deps.db.transaction(async (tx) => {
			const [before] = await tx
				.select({ value: sessions.useProjectSecrets })
				.from(sessions)
				.where(eq(sessions.id, id))
				.for("update");
			if (before === undefined) return undefined;
			const [row] = await tx
				.update(sessions)
				.set({ useProjectSecrets: value })
				.where(eq(sessions.id, id))
				.returning();
			return row && { row, changed: before.value !== value };
		});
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
	 * 新建一个空闲的会话，没有第一句话（#1134）：没有事件、不开始任何一轮、不占项目的「在做」位（状态是 `idle`），`workdir` 已经定好。
	 * 勾选（`grants`）和建会话在同一个事务里核对、写下，核对不过抛 `GrantTargetsNotFoundError`，不留下会话。第一次对它说话
	 * （{@link beginTurn}）才开始第一轮。
	 */
	async createIdle(input: {
		project: ProjectId;
		title: string;
		createdBy: string;
		createdByUserId: string | null;
		grants?: SessionGrants | undefined;
		useProjectSecrets?: boolean;
	}): Promise<SessionRow> {
		const id = randomUUID();
		const now = this.deps.clock.now();
		return this.deps.db.transaction(async (tx) => {
			const [row] = await tx
				.insert(sessions)
				.values({
					id,
					projectId: input.project,
					title: input.title,
					status: "idle",
					createdBy: input.createdBy,
					createdByUserId: input.createdByUserId,
					createdAt: now,
					lastActivityAt: now,
					useProjectSecrets: input.useProjectSecrets ?? false,
					workdir: newSessionWorkdir(id),
				})
				.returning();
			const session = row as SessionRow;
			if (input.grants !== undefined) {
				await lockGrantTargets(tx, input.project, input.grants);
				await writeGrants(tx, session, input.grants);
			}
			return session;
		});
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
		return this.eventFeed.serial(id, async () => {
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
							workdir: newSessionWorkdir(id),
						})
						.returning();
					const session = row as SessionRow;
					// 勾选：会话这一行刚插入、别的事务看不到，所以这里先锁它再锁勾选的东西不会和别的路径互相等。
					if (input.grants !== undefined) {
						await lockGrantTargets(tx, input.project, input.grants);
						await writeGrants(tx, session, input.grants);
					}
					const events: PersistedSessionEvent[] = [
						(await this.insertEvent(tx, session, parsePersistent(user), now)).event,
					];
					let issued: Awaited<ReturnType<typeof issueSessionToken>>;
					if (!queue) {
						const started = { type: "turn_started" as const, turn: 1 };
						events.push((await this.insertEvent(tx, session, parsePersistent(started), now)).event);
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
			await this.eventFeed.publishCommitted(id, created.events);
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
		return this.eventFeed.serial(sessionId, async () => {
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
					// 没有第一句话建出来的会话（#1134）：第一句话成为它的标题。
					const title = firstTitle(user);
					if (forceQueue || (await occupied(tx, project, sessionId))) {
						const [row] = await tx
							.update(sessions)
							.set({ status: "queued", queuedAt: now, lastActivityAt: touched, title })
							.where(eq(sessions.id, sessionId))
							.returning();
						const queued = (
							await this.insertEvent(tx, row as SessionRow, parsePersistent(user), now)
						).event;
						return { outcome: "queued" as const, events: [queued] };
					}
					const [row] = await tx
						.update(sessions)
						.set({
							status: "running",
							currentTurn: sql`${sessions.currentTurn} + 1`,
							lastActivityAt: touched,
							title,
						})
						.where(eq(sessions.id, sessionId))
						.returning();
					const running = row as SessionRow;
					const started = { type: "turn_started" as const, turn: running.currentTurn };
					const events = [
						(await this.insertEvent(tx, running, parsePersistent(user), now)).event,
						(await this.insertEvent(tx, running, parsePersistent(started), now)).event,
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
				await this.eventFeed.publishCommitted(sessionId, begun.events);
			}
			if (begun.outcome !== "started") return begun;
			const { issued, ...result } = begun;
			this.notifyTokensRevoked(issued?.revoked ?? []);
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
		return this.eventFeed.serial(sessionId, async () => {
			const now = this.deps.clock.now();
			const result = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				// 在做、但已经有话排在这一轮后面（正在停止，{@link queueBehind}）的会话也不收插话：那句排着的话是下一轮要交给助手服务的，
				// 插话写在它后面的话，下一轮取到的就是插话。
				if (session.status !== "running" || session.queuedAt !== null)
					return { steered: false as const, status: session.status };
				const { event } = await this.insertEvent(tx, session, parsePersistent(user), now);
				return { steered: true as const, turn: effectiveTurn(session), event };
			});
			if (result.steered) await this.eventFeed.publishCommitted(sessionId, [result.event]);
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
		return this.eventFeed.serial(sessionId, async () => {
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
				const { event } = await this.insertEvent(tx, row as SessionRow, parsePersistent(user), now);
				return { queued: true as const, event };
			});
			if (result.queued) await this.eventFeed.publishCommitted(sessionId, [result.event]);
			return result;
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
			const promoted = await this.eventFeed.serial(next.id, async () => {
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
						const event = (await this.insertEvent(tx, running, parsePersistent(started), now))
							.event;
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
				await this.eventFeed.publishCommitted(next.id, [result.event]);
				this.notifyTokensRevoked(result.issued?.revoked ?? []);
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
		return this.eventFeed.serial(sessionId, async () => {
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
				const { event } = await this.insertEvent(
					tx,
					row as SessionRow,
					parsePersistent(notice),
					now,
				);
				return { cancelled: true as const, event };
			});
			if (result.cancelled) await this.eventFeed.publishCommitted(sessionId, [result.event]);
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
		return this.eventFeed.serial(sessionId, async () => {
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
					const inserted = await this.insertEvent(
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
				const { event } = await this.insertEvent(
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
				await this.eventFeed.publishCommitted(sessionId, result.events);
				this.notifyTokensRevoked(result.revoked);
			}
			return result;
		});
	}

	/**
	 * 改会话的勾选（#495，整份替换）：先核对并锁住勾选的东西（{@link lockGrantTargets}，找不到的抛 `GrantTargetsNotFoundError`），
	 * 最后锁会话那一行（和结束会话 {@link end} 锁同一行，互斥：结束之后不能再改，结束那一刻的勾选就是表里最后的样子），
	 * 已结束的返回 `ended`，什么都不改；换成和原来一样的返回 `unchanged`（「平台管理员的操作」不记）。会话不存在抛
	 * {@link SessionNotFoundError}。不写会话事件。
	 */
	async replaceGrants(
		session: Pick<SessionRow, "id" | "projectId">,
		grants: SessionGrants,
	): Promise<"replaced" | "unchanged" | "ended"> {
		return this.deps.db.transaction(async (tx) => {
			await lockGrantTargets(tx, session.projectId, grants);
			const locked = await lockSession(tx, session.id);
			if (locked.status === "ended") return "ended" as const;
			return (await writeGrants(tx, locked, grants))
				? ("replaced" as const)
				: ("unchanged" as const);
		});
	}

	/**
	 * 勾上或去掉会话勾选里的一项（#495，单项增减）：只改这一项，别的不动，两处同时各改各的不会互相覆盖。锁的先后和整份替换
	 * （{@link replaceGrants}）一样：勾上时先核对并锁住那样东西（{@link lockGrantTargets}，找不到的抛 `GrantTargetsNotFoundError`），
	 * 最后锁会话那一行（和结束会话互斥）；去掉时不核对那样东西（它可能已经删掉了，撤销总是做得成），只锁会话那一行。
	 * 已经是那样的照样成功（幂等），返回 `unchanged`（「平台管理员的操作」不记）。已结束的返回 `ended`，什么都不改。
	 * 会话不存在抛 {@link SessionNotFoundError}。
	 */
	async changeGrant(
		session: Pick<SessionRow, "id" | "projectId">,
		change: GrantChange,
	): Promise<"changed" | "unchanged" | "ended" | "limit"> {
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
			return (await writeGrantChange(tx, locked, change))
				? ("changed" as const)
				: ("unchanged" as const);
		});
	}

	/** 删除一个会话和它的事件。 */
	async delete(sessionId: string): Promise<void> {
		await this.deps.db.delete(sessions).where(eq(sessions.id, sessionId));
		this.eventFeed.liveStates.clear(sessionId);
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
		return this.eventFeed.serial(sessionId, async () => {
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
					if (deleted) this.eventFeed.liveStates.clear(sessionId);
					return deleted;
				})
				.catch((error: unknown) => {
					// 会话已经不在了（别处删了）：没有什么可删的。
					if (error instanceof SessionNotFoundError) return false;
					throw error;
				});
		});
	}
}

/**
 * 会话在工作台上的工作区目录（#1134，ADR 0035）：每个会话一个，同一个项目的两个会话不再共用一个工作区。
 *
 * - 新建的会话：`/work/sessions/<会话 ID>`（工作台的 `/work` 卷下，部署上不用动卷）。每一轮交给助手服务的 `workbench.workdir` 就是它：
 *   pi 的工作目录、系统提示里的路径、skill 写到的位置、每轮结束时平台提交的仓库都是这个目录。
 * - 升级前建的会话（`sessions.workdir` 为 null）：继续用共用的 `/work`，行为不变。它们仍然和别的旧会话共用一个工作区；
 *   要隔离就新开会话。
 *
 * **这不是安全边界**：pi 在工作台上能执行任意命令，用绝对路径照样读得到别的会话的目录（见 ARCHITECTURE「工作区不是安全边界」）。
 * 这里保证的是不被引导过去：cwd、上下文、skill、提交都只在这个会话自己的目录里。
 */

/** 升级前建的会话共用的工作区。 */
/** 没有第一句话建出来的会话的标题。 */
export const EMPTY_SESSION_TITLE = "新会话";

export const SHARED_WORKDIR = "/work";

/** 每个会话的工作区所在的目录。 */
const SESSIONS_ROOT = `${SHARED_WORKDIR}/sessions`;

/** 新会话的工作区。 */
const newSessionWorkdir = (sessionId: string): string => `${SESSIONS_ROOT}/${sessionId}`;

/** 一个会话的工作区：没有记过的（升级前建的）是共用的 `/work`。 */
const sessionWorkdir = (session: { workdir: string | null }): string =>
	session.workdir ?? SHARED_WORKDIR;

/**
 * 没有第一句话建出来的会话（标题还是 {@link EMPTY_SESSION_TITLE}）：第一次说话时换成这句话的标题。**要同时满足「会话里还没有任何用户的话」**：
 * 只看标题的文字会把「第一句话恰好就是『新会话』」的正常会话（含升级前建的）在第二句话时改名。已经有别的标题的不动
 * （第一句话排了队又被撤回时，标题已经是那句话，也不再改）。
 */
function firstTitle(user: SessionEventBody) {
	const text = "text" in user && typeof user.text === "string" ? titleOf(user.text) : null;
	const spoken = sql`exists (select 1 from ${sessionEvents} where ${sessionEvents.sessionId} = ${sessions.id} and ${sessionEvents.type} = 'user_message')`;
	return sql`case when ${sessions.title} = ${EMPTY_SESSION_TITLE} and not ${spoken} and ${text}::text is not null then ${text}::text else ${sessions.title} end`;
}
