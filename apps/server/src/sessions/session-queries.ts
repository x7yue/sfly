import {
	type PersistedSessionEvent,
	SESSION_HISTORY_PAGE,
	SESSION_LIST_LIMIT,
	SessionEventBody,
	type SessionListItem,
	TurnOutcome,
	type WaitingFor,
} from "@sfly/schema";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { projects, sessionEvents, sessions, users } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { isUuid } from "../util/uuid.js";
import {
	type AssistantSource,
	effectiveTurn,
	type SessionRow,
	type SessionStoreDeps,
	toEvent,
	toListItem,
} from "./session-rows.js";

export class SessionQueries {
	constructor(protected readonly deps: SessionStoreDeps) {}

	/** 项目存不存在（路径里的项目标识）。 */
	async projectExists(project: ProjectId): Promise<boolean> {
		const [row] = await this.deps.db
			.select({ id: projects.id })
			.from(projects)
			.where(eq(projects.id, project));
		return row !== undefined;
	}

	/** 一个会话；ID 不是 UUID 或不存在时为 undefined。 */
	async find(id: string): Promise<SessionRow | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.deps.db.select().from(sessions).where(eq(sessions.id, id));
		return row;
	}

	/**
	 * 项目里的会话：在做和排队中的在前，其余按最近活动倒序（#551 的写法）；带上一轮的结局，排队中的带排第几。
	 * 同样活跃的按 ID 排，顺序固定。最多 {@link SESSION_LIST_LIMIT} 个，超出的更早的会话不返回，`truncated` 为 true。
	 */
	async list(project: ProjectId): Promise<{ sessions: SessionListItem[]; truncated: boolean }> {
		const { db } = this.deps;
		const found = await db
			.select()
			.from(sessions)
			.where(eq(sessions.projectId, project))
			.orderBy(
				sql`case when ${sessions.status} in ('running', 'queued') then 0 else 1 end`,
				desc(sessions.lastActivityAt),
				desc(sessions.id),
			)
			// 多取一个：多出来了就是被截断了（`truncated`），页面据此提示。
			.limit(SESSION_LIST_LIMIT + 1);
		const rows = found.slice(0, SESSION_LIST_LIMIT);
		const outcomes = await this.#lastOutcomes(rows.map((row) => row.id));
		// 排队中的会话（和停止途中说了话、排在这一轮后面的会话）排第几：按排队的先后（和轮到谁开始的顺序一致），不是列表里的顺序。
		const positions = new Map<string, number>();
		if (rows.some((row) => row.queuedAt !== null)) {
			for (const [index, row] of (await this.queueOrder(project)).entries()) {
				positions.set(row.id, index + 1);
			}
		}
		return {
			sessions: rows.map((row) =>
				toListItem(row, outcomes.get(row.id) ?? null, positions.get(row.id) ?? null),
			),
			truncated: found.length > SESSION_LIST_LIMIT,
		};
	}

	/** 在做（`running`）、但最近一次活动早于 `before` 的会话。 */
	async staleRunning(before: Date): Promise<SessionRow[]> {
		return this.deps.db
			.select()
			.from(sessions)
			.where(and(eq(sessions.status, "running"), lt(sessions.lastActivityAt, before)));
	}

	/** 此刻在做（`running`）的会话：会话 ID → 这一轮的轮次（所有项目的）。 */
	async runningTurns(): Promise<Map<string, number>> {
		const rows = await this.deps.db.select().from(sessions).where(eq(sessions.status, "running"));
		return new Map(rows.map((row) => [row.id, effectiveTurn(row)]));
	}

	/** 在做（`running`）的会话（所有项目的）。 */
	async allRunning(): Promise<SessionRow[]> {
		return this.deps.db.select().from(sessions).where(eq(sessions.status, "running"));
	}

	/**
	 * 最后收到的那条助手事件的位置（控制面启动时用它带着 `after` 连上助手服务续传，#545）；库里没有助手事件时为 undefined。
	 * 纪元是随机串、没有先后，按事件产生的时间（助手服务盖的）往回找，同一时刻的取序号大的：助手服务重启之后产生的事件晚于重启之前的。
	 * 两个容器的时钟偏差接受（`SESSION_EVENT_TYPES` 一节）；找错的后果由 `hello` 兜住：找到的是旧纪元时，助手服务回的 `hello` 里纪元不同，
	 * 控制面先查库里有没有 `hello` 的这个纪元（{@link SessionQueries.lastSeqOfEpoch}），有就是找错了位置，改用库里的位置重连，不当成重启。
	 */
	async lastAssistantSource(): Promise<AssistantSource | undefined> {
		const [row] = await this.deps.db
			.select({ epoch: sessionEvents.assistantEpoch, seq: sessionEvents.assistantSeq })
			.from(sessionEvents)
			.where(sql`${sessionEvents.assistantEpoch} is not null`)
			.orderBy(desc(sessionEvents.createdAt), desc(sessionEvents.assistantSeq))
			.limit(1);
		return row?.epoch != null && row.seq != null ? { epoch: row.epoch, seq: row.seq } : undefined;
	}

	/** 这个纪元在库里的助手事件的最大序号（`hello` 的纪元和记着的不同时，查库里是不是已经有这个纪元的事件）；没有时为 undefined。 */
	async lastSeqOfEpoch(epoch: string): Promise<number | undefined> {
		const [row] = await this.deps.db
			.select({ seq: sql<number | null>`max(${sessionEvents.assistantSeq})` })
			.from(sessionEvents)
			.where(eq(sessionEvents.assistantEpoch, epoch));
		return row?.seq == null ? undefined : Number(row.seq);
	}

	/** 一个会话上一轮的结局（最近一条 `turn_end`）；没有结束过的一轮时为 null。 */
	async lastOutcome(sessionId: string): Promise<TurnOutcome | null> {
		return (await this.#lastOutcomes([sessionId])).get(sessionId) ?? null;
	}

	async #lastOutcomes(
		ids: string[],
		db: Db | Tx = this.deps.db,
	): Promise<Map<string, TurnOutcome>> {
		const outcomes = new Map<string, TurnOutcome>();
		if (ids.length === 0) return outcomes;
		const rows = await db
			.selectDistinctOn([sessionEvents.sessionId], {
				sessionId: sessionEvents.sessionId,
				outcome: sql<string | null>`${sessionEvents.payload}->>'outcome'`,
			})
			.from(sessionEvents)
			// type 写成字面量：它要和部分索引 session_events_turn_end 的谓词对上（参数化的值规划时不一定用得上）。
			.where(and(inArray(sessionEvents.sessionId, ids), sql`${sessionEvents.type} = 'turn_end'`))
			.orderBy(sessionEvents.sessionId, desc(sessionEvents.seq));
		for (const row of rows) {
			const parsed = TurnOutcome.safeParse(row.outcome);
			if (parsed.success) outcomes.set(row.sessionId, parsed.data);
		}
		return outcomes;
	}

	/**
	 * 一页持久事件（序号升序）：没有 `before` 时是最新的一页，有时是序号比它小的最新一页（往前翻页）；
	 * `hasMore` 为 true 表示更早的还有。
	 */
	async page(
		sessionId: string,
		before?: number,
		db: Db | Tx = this.deps.db,
	): Promise<{ events: PersistedSessionEvent[]; hasMore: boolean }> {
		const rows = await db
			.select()
			.from(sessionEvents)
			.where(
				and(
					eq(sessionEvents.sessionId, sessionId),
					before === undefined ? undefined : lt(sessionEvents.seq, before),
				),
			)
			.orderBy(desc(sessionEvents.seq))
			.limit(SESSION_HISTORY_PAGE + 1);
		return {
			events: rows.slice(0, SESSION_HISTORY_PAGE).reverse().map(toEvent),
			hasMore: rows.length > SESSION_HISTORY_PAGE,
		};
	}

	/**
	 * 读一个会话（`GET /sessions/:id`）：会话那一行、最近的一页持久事件（{@link page}）和上一轮的结局，**取自同一个快照**
	 * （一个 `REPEATABLE READ` 的只读事务）。分开读的话，读到会话那一行之后、读事件之前这一轮结束了，响应里就是「状态在做」
	 * 加上已经带着 `turn_end` 的事件：页面用响应里的状态当时间线的状态（不从事件里重算），事件流又从这页最大的序号之后接，
	 * 这条 `turn_end` 不会再来，页面就永远停在「在做」。会话不存在时为 undefined。
	 */
	async detail(
		sessionId: string,
		before?: number,
	): Promise<
		| {
				row: SessionRow;
				events: PersistedSessionEvent[];
				hasMore: boolean;
				lastOutcome: TurnOutcome | null;
		  }
		| undefined
	> {
		if (!isUuid(sessionId)) return undefined;
		return this.deps.db.transaction(
			async (tx) => {
				const [row] = await tx.select().from(sessions).where(eq(sessions.id, sessionId));
				if (!row) return undefined;
				await this.deps.afterDetailRow?.(sessionId);
				const { events, hasMore } = await this.page(sessionId, before, tx);
				const lastOutcome = (await this.#lastOutcomes([sessionId], tx)).get(sessionId) ?? null;
				return { row, events, hasMore, lastOutcome };
			},
			{ isolationLevel: "repeatable read", accessMode: "read only" },
		);
	}

	/** 序号大于 `after` 的持久事件，序号升序，最多 `limit` 条。 */
	async after(sessionId: string, after: number, limit: number): Promise<PersistedSessionEvent[]> {
		const rows = await this.deps.db
			.select()
			.from(sessionEvents)
			.where(and(eq(sessionEvents.sessionId, sessionId), sql`${sessionEvents.seq} > ${after}`))
			.orderBy(asc(sessionEvents.seq))
			.limit(limit);
		return rows.map(toEvent);
	}

	/** 项目里在做（`running`）的会话；没有时为 undefined（至多一个）。 */
	async running(project: ProjectId): Promise<SessionRow | undefined> {
		const [row] = await this.deps.db
			.select()
			.from(sessions)
			.where(and(eq(sessions.projectId, project), eq(sessions.status, "running")));
		return row;
	}

	/**
	 * 项目里排队的会话（最早的在前，同一时刻的按 ID）和它们各自排第几（从 1 起）。
	 */
	async queued(project: ProjectId): Promise<SessionRow[]> {
		return this.deps.db
			.select()
			.from(sessions)
			.where(and(eq(sessions.projectId, project), eq(sessions.status, "queued")))
			.orderBy(asc(sessions.queuedAt), asc(sessions.id));
	}

	/**
	 * 项目里有排队时间的会话（排队中的，和停止途中说了话、排在这一轮后面的在做的会话），最早的在前（按说话的时刻排，不插队），
	 * 同一时刻的按 ID：它们各自开始下一轮的先后，也是页面显示「排在第几位」的依据。
	 */
	async queueOrder(project: ProjectId): Promise<SessionRow[]> {
		return this.deps.db
			.select()
			.from(sessions)
			.where(and(eq(sessions.projectId, project), sql`${sessions.queuedAt} is not null`))
			.orderBy(asc(sessions.queuedAt), asc(sessions.id));
	}

	/**
	 * 会话发起人的登录名（命令环境的 `SFLY_LOGIN_NAME`，#495、#868）。开始了一轮、签发了会话令牌的会话一定有发起人的用户；
	 * 没有（建于登录之前的会话）是调用方先该拦住的，到这里没有是代码错了。
	 */
	async creatorLoginName(row: SessionRow): Promise<string> {
		const userId = row.createdByUserId;
		if (userId === null) throw new Error(`会话 ${row.id} 没有发起人的用户`);
		const [user] = await this.deps.db
			.select({ loginName: users.loginName })
			.from(users)
			.where(eq(users.id, userId));
		if (!user) throw new Error(`会话 ${row.id} 的发起人 ${userId} 不存在`);
		return user.loginName;
	}

	/** 排队的会话排第几（从 1 起，见 {@link queueOrder}）；没有排队时间时为 null。 */
	async queuePosition(row: SessionRow): Promise<number | null> {
		if (row.queuedAt === null) return null;
		const order = await this.queueOrder(row.projectId);
		const index = order.findIndex((other) => other.id === row.id);
		return index < 0 ? null : index + 1;
	}

	/** 有排队的会话、却没有会话在做的项目（控制面启动时和每分钟的兜底里开始它们的最早一个）。 */
	async projectsWaitingForTurn(): Promise<ProjectId[]> {
		const rows = await this.deps.db
			.selectDistinct({ project: sessions.projectId })
			.from(sessions)
			.where(
				and(
					eq(sessions.status, "queued"),
					sql`not exists (select 1 from ${sessions} as running where running.project_id = ${sessions.projectId} and running.status = 'running')`,
				),
			);
		return rows.map((row) => row.project);
	}

	/** 会话最近的一句用户的话（排队中的会话轮到它时，要交给助手服务的就是它）；没有时为 undefined。 */
	async lastUserMessage(sessionId: string): Promise<
		| {
				message_id: string;
				text: string;
				steer: boolean;
				author: string;
				author_user_id: string | null;
		  }
		| undefined
	> {
		const [row] = await this.deps.db
			.select({ payload: sessionEvents.payload })
			.from(sessionEvents)
			.where(
				and(eq(sessionEvents.sessionId, sessionId), sql`${sessionEvents.type} = 'user_message'`),
			)
			.orderBy(desc(sessionEvents.seq))
			.limit(1);
		if (!row) return undefined;
		const parsed = SessionEventBody.safeParse({ type: "user_message", ...row.payload });
		return parsed.success && parsed.data.type === "user_message" ? parsed.data : undefined;
	}

	/**
	 * 一个会话排第几、在等谁（排队中，或停止途中说了话、排在这一轮后面的在做的会话）：没有排队时间的都是 null；项目里没有会话在做时
	 * 在等谁是 null（排队的会话在等助手服务或工作台恢复、等下一次开始）。接口的会话视图、`turn_queued`、快照共用。
	 */
	async queueState(
		row: SessionRow,
	): Promise<{ position: number | null; waitingFor: WaitingFor | null }> {
		if (row.queuedAt === null) return { position: null, waitingFor: null };
		const running = await this.running(row.projectId);
		return {
			position: await this.queuePosition(row),
			waitingFor: running
				? { session_id: running.id, title: running.title, created_by: running.createdBy }
				: null,
		};
	}
}
