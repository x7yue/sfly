import {
	PERSISTED_SESSION_EVENT_TYPES,
	type PersistedSessionEvent,
	SessionEventBody,
	type SessionListItem,
	type SessionStatus,
	type TurnOutcome,
	type WaitingFor,
} from "@sfly/schema";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { type sessionEvents, sessions } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/** 库里的一个会话。 */
export type SessionRow = typeof sessions.$inferSelect;

/** 助手服务发来的持久事件在助手服务里的位置：纪元加纪元内的序号（协议的 `AssistantStreamRecord.epoch`、`seq`）。 */
export interface AssistantSource {
	epoch: string;
	seq: number;
}

/** 一条事件流的快照里来自库的那几项（{@link SessionStore.follow}）。 */
export interface SnapshotBase {
	status: SessionStatus;
	position: number | null;
	waitingFor: WaitingFor | null;
}

const PERSISTED: ReadonlySet<string> = new Set(PERSISTED_SESSION_EVENT_TYPES);

/** 事件类型是不是持久的（落库的）。 */
export const isPersistedType = (type: string): boolean => PERSISTED.has(type);

/** 会话在列表里的样子：`queuePosition` 是排队中的会话排第几（从 1 起），不在排队时不给（null）。 */
export function toListItem(
	row: SessionRow,
	lastTurnOutcome: TurnOutcome | null,
	queuePosition: number | null = null,
): SessionListItem {
	return {
		id: row.id,
		title: row.title,
		status: row.status,
		created_by: row.createdBy,
		created_at: row.createdAt.toISOString(),
		last_activity_at: row.lastActivityAt.toISOString(),
		queue_position: row.queuedAt !== null ? queuePosition : null,
		last_turn_outcome: lastTurnOutcome,
		use_project_secrets: row.useProjectSecrets,
	};
}

export type EventRow = typeof sessionEvents.$inferSelect;

/** 库里的一行事件 → 读事件的一方看到的形状：`payload` 是事件里除 `type` 以外的字段，加上 `seq` 和 `at`。 */
export function toEvent(row: EventRow): PersistedSessionEvent {
	return {
		...row.payload,
		type: row.type,
		seq: row.seq,
		at: row.createdAt.toISOString(),
	} as PersistedSessionEvent;
}

/** 同一个项目里已经有一个在做（`running`）的会话：同一时刻只跑一轮（`sessions_one_running_per_project`）。 */
export class ProjectBusyError extends Error {
	constructor(readonly project: string) {
		super(`项目 ${project} 里已经有一个会话在做`);
	}
}

/** 违反了一个唯一约束（沿着 `cause` 找：drizzle 把数据库错误包了一层）。 */
export function violates(error: unknown, constraint: string): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const fields = e as { code?: unknown; constraint?: unknown };
		if (fields.code === "23505" && fields.constraint === constraint) return true;
	}
	return false;
}

/** 持久事件的内容要过 schema，不持久的类型不能落库。 */
export function parsePersistent(body: SessionEventBody): SessionEventBody {
	if (!isPersistedType(body.type)) {
		throw new Error(`会话事件 ${body.type} 不持久，不能落库（用 publish 推送）`);
	}
	return SessionEventBody.parse(body);
}

/** 会话此刻在做的那一轮：在做的会话没有记过轮次（旧数据、测试里直接写库造的）时当作第 1 轮。 */
export const effectiveTurn = (session: Pick<SessionRow, "currentTurn">): number =>
	Math.max(1, session.currentTurn);

/** 提示里引用一句话的原文：太长的截断（按字符，不切开代理对）。 */
export function clip(text: string, max = 40): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

/** 事务里记一条持久事件的结果：落库（或已有）的事件，以及是不是重复的（这一轮已经有 `turn_end`）。 */
export interface Inserted {
	event: PersistedSessionEvent;
	duplicate: boolean;
	/** 这条 `turn_end` 把会话从「在做」改回了空闲（这个项目的位置空出来了，排队的可以开始）。 */
	endedTurn: boolean;
	project: ProjectId;
	/** 这条 `turn_end` 同一个事务里吊销的会话令牌（提交之后通知路由层）。 */
	revoked: string[];
}

/** 助手服务发来的事件为什么不收：会话不存在、不在做、不是此刻在做的那一轮。 */
export type DropReason = "unknown_session" | "not_running" | "other_turn";

export function dropReason(
	session: Pick<SessionRow, "status" | "currentTurn">,
	turn: number,
): DropReason | undefined {
	if (session.status !== "running") return "not_running";
	return turn === effectiveTurn(session) ? undefined : "other_turn";
}

/**
 * 项目里有没有**别的**会话占着位置：在做的（`running`），或者排队的（`queued`：排队的先来，新来的不能插队）。
 * 事务里查；并发的两个请求可能同时看到没有，那时由唯一约束（`sessions_one_running_per_project`）裁判，输的排队。
 */
export async function occupied(tx: Tx, project: ProjectId, exceptId: string): Promise<boolean> {
	const [row] = await tx
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.projectId, project),
				ne(sessions.id, exceptId),
				inArray(sessions.status, ["running", "queued"]),
			),
		)
		.limit(1);
	return row !== undefined;
}

/**
 * 事务里锁住会话那一行并取出它；不存在时抛 {@link SessionNotFoundError}。**锁的强度是 `FOR NO KEY UPDATE`**，不是 `FOR UPDATE`：
 * 记着会话引用的行（`runs.session_id`、`orchestration_versions.session_id`、`api_tokens` 的组合外键）插入时，外键检查给会话那一行
 * 加 `FOR KEY SHARE`，一直持有到事务结束；`FOR UPDATE` 和它冲突，`FOR NO KEY UPDATE` 不冲突，同一个会话的事件之间仍然互斥
 * （序号靠它串行）。这一把是每条路径上最后拿的一把数据库锁（docs/ARCHITECTURE.md §6.6「会话令牌」的锁顺序）。
 */
export async function lockSession(tx: Tx, sessionId: string): Promise<SessionRow> {
	const [session] = await tx
		.select()
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.for("no key update");
	if (!session) throw new SessionNotFoundError(sessionId);
	return session;
}

/**
 * 会话令牌的写（触发、保存、恢复、复制）的事务里，等行锁最多等多久（毫秒）：超时这一次请求以明确的错误结束、事务回滚
 * （{@link isLockTimeout}，HTTP 503），不让任何一种没想到的等待变成永远卡住。正常时这些路径只等别的事务提交，毫秒级。
 */
export const DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS = 5_000;

/** 这个错误是不是「等锁超时」（PostgreSQL 的 `lock_not_available`，沿着 `cause` 找：drizzle 把数据库错误包了一层）。 */
export function isLockTimeout(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if ((e as { code?: unknown }).code === "55P03") return true;
	}
	return false;
}

/** 新建会话没接住时，还算「没被碰过」的事件类型（控制面自己写的）：用户的话、一轮的开始和结局。 */
export const CONTROL_PLANE_ONLY_EVENTS: ReadonlySet<string> = new Set([
	"user_message",
	"turn_started",
	"turn_end",
]);

/** 写事件时会话不存在。 */
export class SessionNotFoundError extends Error {
	constructor(readonly sessionId: string) {
		super(`会话 ${sessionId} 不存在`);
	}
}

export interface SessionStoreDeps {
	db: Db;
	clock: Clock;
	/**
	 * 测试用的缝：一条持久事件提交之后、发布之前调用（并等它），用来在这两步之间停住，验证发布顺序和
	 * 「补发不会读到提交了但还没发布的事件」。生产里不传。
	 */
	afterCommit?: (sessionId: string, event: PersistedSessionEvent) => Promise<void>;
	/** 不该抛出去、只记日志的错误（平台记录发布失败）。 */
	onError?: (what: string, error: unknown) => void;
	/**
	 * 会话令牌被吊销（一轮结束、会话结束、下一轮签发时吊销上一枚）、事务提交**之后**调用，参数是令牌的 ID：路由层据此关掉用它
	 * 打开着的事件流（控制面里的 `RevocationBus`）。不等它，抛的错只记日志。
	 */
	onTokensRevoked?: (tokenIds: readonly string[]) => void;
	/** 会话令牌的写的事务里等行锁最多等多久（毫秒），默认 {@link DEFAULT_SESSION_WRITE_LOCK_TIMEOUT_MS}；测试里调小。 */
	writeLockTimeoutMs?: number;
	/** 推送指针多到这个数时顺手清掉闲置的，默认 1000；测试里调小，验证清理只清闲置的、不清还在用的。 */
	cursorSweepSize?: number;
	/** 推送指针闲置多久（毫秒）可以清掉，默认 10 分钟（写事务最长也只等锁等待的上限，远小于它）；测试里调小。 */
	cursorIdleMs?: number;
	/**
	 * 测试用的缝：{@link SessionQueries.detail} 读到会话那一行之后、读事件之前调用（并等它），用来在这两步之间让这个会话
	 * 提交别的事件，验证读到的三样东西来自同一个快照。生产里不传。
	 */
	afterDetailRow?: (sessionId: string) => Promise<void>;
}
