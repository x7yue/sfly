import {
	type ApprovableKind,
	type PendingOperationStatus,
	type PersistedSessionEvent,
	type SessionEvent,
	SessionEventBody,
} from "@sfly/schema";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { sessionEvents, sessions } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { type FollowSink, follow } from "./follow.js";
import { SessionFeed } from "./session-feed.js";
import { SessionQueries } from "./session-queries.js";
import {
	type AssistantSource,
	clip,
	type DropReason,
	dropReason,
	type EventRow,
	effectiveTurn,
	type Inserted,
	isPersistedType,
	lockSession,
	parsePersistent,
	type SessionRow,
	type SnapshotBase,
	toEvent,
	violates,
} from "./session-rows.js";
import { maskSessionTokens, revokeSessionTokens } from "./session-tokens.js";

/**
 * 会话事件的记录和推送：`SessionStore`（./session-store.ts）的下面一层。在事务里给会话记一条持久事件（取序号、登记推送指针、落库，
 * {@link SessionEvents.insertEvent}），提交之后按序号推送（./session-feed.ts）；`append` 系列（控制面自己写的、助手服务发来的、
 * 控制面补的一轮的结局）、平台记录、不持久的事件和事件流（`follow`、快照）都在这里。
 *
 * **这一层也改会话那一行**，不只写事件：一轮的结束是随 `turn_end` 这条事件在同一个事务里记下的（会话从在做改回空闲或排队中、
 * 轮次抬到这一轮、吊销这一轮的会话令牌，都在 `insertEvent` 里），每条事件也更新 `last_activity_at`。
 *
 * 上面一层 `SessionStore` 是会话状态的转移（建会话、开始一轮、插话、排在后面、开始排队的、撤出队列、结束），每一个转移都由这一层的
 * `insertEvent` 记下来；这一层不调上面一层。给上面一层用的只有三样（`protected`）：`eventFeed`、`insertEvent`、`notifyTokensRevoked`，
 * 其余（一轮结束的监听、确认送到的插话）是这一层私有的。
 *
 * **这条继承链（`SessionQueries` ← `SessionEvents` ← `SessionStore`）不再加层**（#844）：以后还要拆，是把事件的记录做成一个
 * 独立的对象、由会话状态的转移持有，那是设计改动，先出方案。
 */
export class SessionEvents extends SessionQueries {
	/**
	 * 发布：推送指针、现场和每个会话一条链（./session-feed.ts）；补推时读库用 {@link SessionQueries.after}。
	 * `protected` 只为了让 `SessionStore` 的状态转移排在同一条链上、提交之后经它推送，别处不用。
	 */
	protected readonly eventFeed = new SessionFeed(this.deps, (sessionId, after, limit) =>
		this.after(sessionId, after, limit),
	);

	/** 内存里推送指针的个数（测试验证清理用；多了会顺手清掉闲置的）。 */
	get cursorCount(): number {
		return this.eventFeed.cursorCount;
	}

	/** 一轮结束、项目的位置空出来之后调用（见 {@link SessionEvents.onTurnEnd}）。 */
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

	/**
	 * 会话令牌在事务里吊销了、事务已经提交：通知路由层关掉用它打开着的事件流（不等它；出错只记日志，吊销已经生效）。
	 * `protected` 只为了让 `SessionStore` 开始一轮、开始排队的、结束会话时也能通知，别处不用。
	 */
	protected notifyTokensRevoked(tokenIds: readonly string[]): void {
		if (tokenIds.length === 0) return;
		try {
			this.deps.onTokensRevoked?.(tokenIds);
		} catch (error) {
			this.deps.onError?.("session token revocation not broadcast:", error);
		}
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
		return this.eventFeed.serial(sessionId, async () => {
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
				return (await this.insertEvent(tx, session, parsePersistent(body), this.deps.clock.now()))
					.event;
			});
			if (stored) await this.eventFeed.publishCommitted(sessionId, [stored]);
			return stored;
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
		return this.eventFeed.serial(sessionId, async () => {
			const stored = await this.deps.db.transaction(async (tx) => {
				const session = await lockSession(tx, sessionId);
				return this.insertEvent(tx, session, parsed, at);
			});
			if (!stored.duplicate) await this.eventFeed.publishCommitted(sessionId, [stored.event]);
			this.notifyTokensRevoked(stored.revoked);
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
		return this.eventFeed.serial(sessionId, async () => {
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
					return { stored: await this.insertEvent(tx, session, parsed, at, source) };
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
				await this.eventFeed.publishCommitted(sessionId, [result.stored.event]);
			this.notifyTokensRevoked(result.stored.revoked);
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
		return this.eventFeed.serial(sessionId, async () => {
			const [session] = await this.deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.id, sessionId));
			const dropped = session ? dropReason(session, turn) : "unknown_session";
			if (dropped !== undefined) return { dropped };
			if (parsed.type === "steer_queue") this.#trackSteerQueue(sessionId, turn, parsed);
			// 快照累积的是通过了上面的校验、还没有打码的原文（逐条打码认不出被拆在两条增量里的令牌，见 `./live-state.ts`）；
			// 推给订阅者的是打过码的。
			this.eventFeed.emit(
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
		return this.eventFeed.serial(sessionId, async () => {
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
					drops.push(await this.insertEvent(tx, session, parsePersistent(dropped), at));
				}
				return { drops, end: await this.insertEvent(tx, session, parsed, at) };
			});
			for (const drop of stored.drops)
				await this.eventFeed.publishCommitted(sessionId, [drop.event]);
			if (!stored.end.duplicate)
				await this.eventFeed.publishCommitted(sessionId, [stored.end.event]);
			this.notifyTokensRevoked(stored.end.revoked);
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
		return (await this.insertEvent(tx, session, parsed, this.deps.clock.now())).event;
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
		return (await this.insertEvent(tx, session, parsed, this.deps.clock.now())).event;
	}

	/**
	 * 把已经提交的平台记录推送给订阅这个会话的连接（{@link recordPlatform} 的收尾），在事务提交**之后**调用。排到这个会话的链上
	 * 推送，但**不等它**：调用方（引擎的锁里、请求的处理函数里）不被链上的事件拖住，推送在后台做。推送的顺序等于序号的顺序
	 * （{@link SessionFeed.#publishInOrder}），不论它和助手事件谁先提交、谁先排到链上。
	 * 推送失败只记日志，不抛出去：记录已经提交了，不能让它把已经提交的运行变成 500、挡住后面的派发；没有推出去的这一条，
	 * 下一条持久事件推送的时候会从库里补上（订阅的一方看到的序号仍然连续），重连的订阅从库里补发。
	 */
	announce(sessionId: string, event: PersistedSessionEvent): void {
		void this.eventFeed
			.serial(sessionId, () => this.eventFeed.publishCommitted(sessionId, [event]))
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
	 *
	 * **只给这一层和 `SessionStore` 的状态转移用**（`protected` 只为了让子类调得到），**一定在锁住会话那一行的事务里调**：
	 * 序号在行锁下取、推送指针在取序号的那一刻登记，提交的先后才是序号的先后。
	 */
	protected async insertEvent(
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
		this.eventFeed.begin(session.id, (last?.seq ?? 0) + 1);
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
		this.eventFeed.emit(sessionId, SessionEventBody.parse(body) as SessionEvent);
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
		// `SessionService.#announceQueue`（`queue-announce.ts` 的 `announceQueue`）在会话的链**外**读库、发布：队列变化的事务提交之后、这一次读库之前，新的 `turn_queued` 已经发布
		// 又进了缓冲时，缓冲先放、快照后放，快照带的排位可能比缓冲里的 `turn_queued` 旧（读库在提交之前）；页面停在旧排位，直到下一次队列变化。
		// 状态本身不受影响：状态变化（`turn_started`、`turn_end` ……）都是持久事件，在链上依次落库、发布。
		let base: SnapshotBase | undefined;
		return follow(
			{
				subscribe: (listener) => this.eventFeed.live.subscribe(sessionId, listener),
				// 补发读库排在这个会话的链上：读到的事件一定已经发布过，缓冲里排在它前面的增量才判断得了先后。
				read: (from, limit) =>
					this.eventFeed.serial(sessionId, async () => {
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
				? this.eventFeed.liveStates.parts(sessionId)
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
