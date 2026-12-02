// 访问检查读的数据（凭据、用户、成员、资源所在的项目）。接口和实现分开：鉴权模块（./access-guard.ts）只认接口，
// 可以不连数据库单独测试；数据库实现在这个文件里。
import { randomUUID } from "node:crypto";
import type { AdminActionDone, SessionStatus } from "@sfly/schema";
import { and, eq, gt, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { taskIsActive } from "../agents/task-credentials.js";
import type { Db } from "../db/database.js";
import {
	agentCredentials,
	agents,
	apiTokens,
	logins,
	orchestrations,
	type ProjectRole,
	platformAdminActions,
	projectMembers,
	projects,
	runs,
	sessionScenarios,
	sessions,
	tasks,
	users,
} from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { isUuid } from "../util/uuid.js";

/** 凭据背后的用户；停用的用户的全部凭据立即无效。 */
export interface StoredUser {
	id: string;
	displayName: string;
	disabledAt: Date | null;
	isPlatformAdmin: boolean;
}

/** 库里的令牌（个人、项目、会话、任务凭据）。 */
export interface StoredToken {
	id: string;
	kind: "personal" | "project" | "session" | "task";
	name: string;
	/** 令牌的所属用户（个人令牌）或发起人（会话令牌）；项目令牌和任务凭据没有。 */
	user: StoredUser | null;
	/** 项目令牌所属的项目；个人令牌限定的项目（没有限定为 null）；会话令牌、任务凭据限定的项目。 */
	projectId: ProjectId | null;
	scopes: readonly string[];
	expiresAt: Date | null;
	revokedAt: Date | null;
	/** 最后一次使用的时间（节流过的，见 {@link AccessStore.touchToken}）；从没用过为 null。 */
	lastUsedAt: Date | null;
	/** 会话令牌属于的会话（库里的约束要求会话令牌有会话）；其余令牌为 null。 */
	sessionId: string | null;
	/**
	 * 任务凭据：这次任务尝试此刻还在 Agent 手上（派发中、执行中）才为 true，结束、取消、租约过期之后为 false，
	 * 凭据随之失效（src/agents/task-credentials.ts）；其余令牌为 null。
	 */
	taskActive: boolean | null;
	/**
	 * 会话令牌所属的会话（取令牌时联表读出）：所在的项目、发起人、状态。访问检查核对令牌行上的项目、发起人和它们对得上、
	 * 会话没有结束（对不上、已结束的当作不认识的令牌）。不是会话令牌，或者会话不存在（库里的外键不让这样）为 null。
	 */
	session: { projectId: ProjectId; createdByUserId: string | null; status: SessionStatus } | null;
}

/** 库里的登录（控制台的 Cookie）。 */
export interface StoredLogin {
	id: string;
	user: StoredUser;
	lastUsedAt: Date;
	idleExpiresAt: Date;
	revokedAt: Date | null;
}

/** 库里的 Agent 凭据：按台签发的（项目 + 名字），或旧式的共享令牌（默认项目，不限名字）。 */
export interface StoredAgentCredential {
	kind: "agent" | "shared";
	projectId: ProjectId;
	agentName: string | null;
	/** 开发 Agent 的凭据记在编辑者名下：用户被停用时它随之失效；按台签发的和共享令牌没有用户。 */
	user: StoredUser | null;
	revokedAt: Date | null;
}

/** 平台管理员在不是成员的项目里做的一次写操作（`platform_admin_actions` 的一行）。 */
export interface AdminWrite {
	projectId: ProjectId;
	userId: string;
	at: Date;
	route: string;
	resourceKind: string;
	resourceId: string | null;
	tokenName: string | null;
	/** 他这时在这个项目里的角色；不是成员为 null。 */
	memberRole: ProjectRole | null;
}

/** 「项目 + 用户」的键（{@link AccessStore.liveMemberships}）。 */
export const membershipKey = (project: string, userId: string): string => `${project}\n${userId}`;

export interface AccessStore {
	/** 按哈希找令牌（`hashCredential`）。 */
	tokenByHash(hash: string): Promise<StoredToken | undefined>;
	/**
	 * 用了一次令牌：记下最后使用的时间。同一个令牌上一次记录离现在不到 `intervalMs` 就不写：返回有没有写。
	 * 判断放在更新语句里（`last_used_at is null or last_used_at <= at - interval`），并发的请求只有一个写成功，
	 * 不会每个请求写一次库。
	 */
	touchToken(id: string, at: Date, intervalMs: number): Promise<boolean>;
	/** 按 Cookie 的哈希找登录。 */
	loginByCookieHash(hash: string): Promise<StoredLogin | undefined>;
	/** 用了一次登录：记下最后使用的时间，并把空闲期限顺延。 */
	touchLogin(id: string, lastUsedAt: Date, idleExpiresAt: Date): Promise<void>;
	agentCredentialByHash(hash: string): Promise<StoredAgentCredential | undefined>;
	/**
	 * 这些登录和令牌里现在还有效的（没吊销、没过期、所属用户没停用）：打开着的事件流定期按它重新检查凭据，
	 * 命令行重置密码、直接改库、空闲期限到了这些进程内收不到通知的失效，也能把打开的流关掉。每种一次查询，查一批。
	 */
	liveCredentials(
		ids: { loginIds: readonly string[]; tokenIds: readonly string[] },
		now: Date,
	): Promise<{ loginIds: Set<string>; tokenIds: Set<string> }>;
	/**
	 * 这些「项目 + 用户」里，用户此刻还能读这个项目的（是成员，或者是平台管理员）：打开着的事件流定期重新检查用（#499）。
	 * 返回 {@link membershipKey} 的集合。
	 */
	liveMemberships(pairs: readonly { project: ProjectId; userId: string }[]): Promise<Set<string>>;
	/** 用户在项目里的角色；不是成员时为 undefined。 */
	role(project: ProjectId, userId: string): Promise<ProjectRole | undefined>;
	/** 按 ID 读用户（批准执行的票据用掉时，读批准人此刻的样子：停用、平台管理员标记，#496）；没有这个用户为 undefined。 */
	user(id: string): Promise<StoredUser | undefined>;
	projectExists(project: ProjectId): Promise<boolean>;
	/**
	 * 场景所在的项目和建它的会话（`orchestrations.session_id`，不是会话建的为 null，#495）：一次读出（访问检查得出项目和核对
	 * 「会话能不能写这个场景」是同一行）。`grantedTo` 是会话 ID 时同一条查询里一起读出这个会话有没有勾选它（`session_scenarios`），
	 * 为 null 时不读勾选、`granted` 是 false（只有会话令牌的写才要它）。场景不存在为 undefined。
	 */
	scenarioOwner(
		id: string,
		grantedTo: string | null,
	): Promise<{ projectId: ProjectId; sessionId: string | null; granted: boolean } | undefined>;
	/** 运行、任务所在的项目；不存在时为 undefined（任务经它所属的运行）。 */
	projectOfRun(id: string): Promise<ProjectId | undefined>;
	projectOfTask(id: string): Promise<ProjectId | undefined>;
	/** 会话所在的项目；不存在时为 undefined。 */
	projectOfSession(id: string): Promise<ProjectId | undefined>;
	/** 运行是哪个会话触发的（`runs.session_id`）：不是会话触发的为 null，运行不存在为 undefined。 */
	sessionOfRun(id: string): Promise<string | null | undefined>;
	/**
	 * 运行所在的项目和它是哪个会话触发的：一次读出（访问检查得出项目和核对「只能取消自己触发的运行」是同一行，
	 * 分两次读是白白多一次）；运行不存在为 undefined。
	 */
	runOwner(id: string): Promise<{ projectId: ProjectId; sessionId: string | null } | undefined>;
	/** 任务所在的项目，以及派给了哪台 Agent（排队中、内置节点的任务没有）。 */
	taskAssignment(
		id: string,
	): Promise<{ projectId: ProjectId; agentName: string | null } | undefined>;
	/** 记一次平台管理员的写，返回记录的 ID（请求结束时用它回填响应的状态码）。 */
	recordAdminWrite(write: AdminWrite): Promise<string>;
	/** 回填响应的状态码，和这次写做了什么（写入的那一处没有填的为 undefined，不改那一列）。 */
	completeAdminWrite(id: string, status: number, done: AdminActionDone | undefined): Promise<void>;
}

const userColumns = {
	id: users.id,
	displayName: users.displayName,
	disabledAt: users.disabledAt,
	isPlatformAdmin: users.isPlatformAdmin,
};

/** 数据库实现：每个方法一条查询。 */
export class DbAccessStore implements AccessStore {
	constructor(private readonly db: Db) {}

	async tokenByHash(hash: string): Promise<StoredToken | undefined> {
		const [row] = await this.db
			.select({
				id: apiTokens.id,
				kind: apiTokens.kind,
				name: apiTokens.name,
				projectId: apiTokens.projectId,
				scopes: apiTokens.scopes,
				expiresAt: apiTokens.expiresAt,
				revokedAt: apiTokens.revokedAt,
				lastUsedAt: apiTokens.lastUsedAt,
				sessionId: apiTokens.sessionId,
				taskStatus: tasks.status,
				taskAgentDisabledAt: agents.disabledAt,
				// 任务凭据派发时这条连接用的那个 Agent 凭据（任务凭据跟着它：它被吊销之后立刻不认；
				// 不看这个名字有没有别的有效凭据，那样重新签发一个就让它又被认了）。
				taskCredentialRevokedAt: agentCredentials.revokedAt,
				sessionProjectId: sessions.projectId,
				sessionCreatedBy: sessions.createdByUserId,
				sessionStatus: sessions.status,
				user: userColumns,
			})
			.from(apiTokens)
			.leftJoin(users, eq(users.id, apiTokens.userId))
			.leftJoin(tasks, eq(tasks.id, apiTokens.taskId))
			.leftJoin(
				agents,
				and(eq(agents.projectId, tasks.projectId), eq(agents.name, tasks.agentName)),
			)
			.leftJoin(agentCredentials, eq(agentCredentials.id, apiTokens.agentCredentialId))
			.leftJoin(sessions, eq(sessions.id, apiTokens.sessionId))
			.where(eq(apiTokens.tokenHash, hash));
		return (
			row && {
				id: row.id,
				kind: row.kind,
				name: row.name,
				user: row.user,
				projectId: row.projectId,
				scopes: row.scopes,
				expiresAt: row.expiresAt,
				revokedAt: row.revokedAt,
				lastUsedAt: row.lastUsedAt,
				sessionId: row.sessionId,
				taskActive:
					row.taskStatus === null
						? null
						: taskIsActive(row.taskStatus, {
								agentDisabled: row.taskAgentDisabledAt !== null,
								credentialRevoked: row.taskCredentialRevokedAt !== null,
							}),
				session:
					row.sessionProjectId === null || row.sessionStatus === null
						? null
						: {
								projectId: row.sessionProjectId,
								createdByUserId: row.sessionCreatedBy,
								status: row.sessionStatus,
							},
			}
		);
	}

	async touchToken(id: string, at: Date, intervalMs: number): Promise<boolean> {
		const rows = await this.db
			.update(apiTokens)
			.set({ lastUsedAt: at })
			.where(
				and(
					eq(apiTokens.id, id),
					or(
						isNull(apiTokens.lastUsedAt),
						lte(apiTokens.lastUsedAt, new Date(at.getTime() - intervalMs)),
					),
				),
			)
			.returning({ id: apiTokens.id });
		return rows.length > 0;
	}

	async loginByCookieHash(hash: string): Promise<StoredLogin | undefined> {
		const [row] = await this.db
			.select({
				id: logins.id,
				lastUsedAt: logins.lastUsedAt,
				idleExpiresAt: logins.idleExpiresAt,
				revokedAt: logins.revokedAt,
				user: userColumns,
			})
			.from(logins)
			.innerJoin(users, eq(users.id, logins.userId))
			.where(eq(logins.cookieHash, hash));
		return row;
	}

	async touchLogin(id: string, lastUsedAt: Date, idleExpiresAt: Date): Promise<void> {
		await this.db.update(logins).set({ lastUsedAt, idleExpiresAt }).where(eq(logins.id, id));
	}

	async agentCredentialByHash(hash: string): Promise<StoredAgentCredential | undefined> {
		const [row] = await this.db
			.select({
				kind: agentCredentials.kind,
				projectId: agentCredentials.projectId,
				agentName: agentCredentials.agentName,
				revokedAt: agentCredentials.revokedAt,
				user: userColumns,
			})
			.from(agentCredentials)
			.leftJoin(users, eq(users.id, agentCredentials.userId))
			.where(eq(agentCredentials.tokenHash, hash));
		return row;
	}

	async liveCredentials(
		ids: { loginIds: readonly string[]; tokenIds: readonly string[] },
		now: Date,
	): Promise<{ loginIds: Set<string>; tokenIds: Set<string> }> {
		const [liveLogins, liveTokens] = await Promise.all([
			ids.loginIds.length === 0
				? []
				: this.db
						.select({ id: logins.id })
						.from(logins)
						.innerJoin(users, eq(users.id, logins.userId))
						.where(
							and(
								inArray(logins.id, [...ids.loginIds]),
								isNull(logins.revokedAt),
								gt(logins.idleExpiresAt, now),
								isNull(users.disabledAt),
							),
						),
			ids.tokenIds.length === 0
				? []
				: this.db
						.select({ id: apiTokens.id })
						.from(apiTokens)
						.leftJoin(users, eq(users.id, apiTokens.userId))
						.leftJoin(sessions, eq(sessions.id, apiTokens.sessionId))
						.where(
							and(
								inArray(apiTokens.id, [...ids.tokenIds]),
								isNull(apiTokens.revokedAt),
								or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
								// 项目令牌没有用户（左连接出来是空）；有用户的，用户没停用。
								isNull(users.disabledAt),
								// 会话令牌：会话没有结束、发起人和令牌的用户一致（取令牌时的核对，`tokenByHash`）；已打开的事件流也一样，
								// 会话结束之后它的令牌从此无效，不等令牌被吊销。别的令牌没有会话，不受影响。
								or(
									isNull(apiTokens.sessionId),
									and(ne(sessions.status, "ended"), eq(sessions.createdByUserId, apiTokens.userId)),
								),
							),
						),
		]);
		return {
			loginIds: new Set(liveLogins.map((row) => row.id)),
			tokenIds: new Set(liveTokens.map((row) => row.id)),
		};
	}

	async liveMemberships(
		pairs: readonly { project: ProjectId; userId: string }[],
	): Promise<Set<string>> {
		const userIds = [...new Set(pairs.map((pair) => pair.userId))];
		if (userIds.length === 0) return new Set();
		const [members, admins] = await Promise.all([
			this.db
				.select({ project: projectMembers.projectId, userId: projectMembers.userId })
				.from(projectMembers)
				.where(inArray(projectMembers.userId, userIds)),
			this.db
				.select({ id: users.id })
				.from(users)
				.where(and(inArray(users.id, userIds), eq(users.isPlatformAdmin, true))),
		]);
		const live = new Set(members.map((row) => membershipKey(row.project, row.userId)));
		const adminIds = new Set(admins.map((row) => row.id));
		for (const pair of pairs) {
			if (adminIds.has(pair.userId)) live.add(membershipKey(pair.project, pair.userId));
		}
		return live;
	}

	async user(id: string): Promise<StoredUser | undefined> {
		const [row] = await this.db
			.select({
				id: users.id,
				displayName: users.displayName,
				disabledAt: users.disabledAt,
				isPlatformAdmin: users.isPlatformAdmin,
			})
			.from(users)
			.where(eq(users.id, id));
		return row;
	}

	async role(project: ProjectId, userId: string): Promise<ProjectRole | undefined> {
		const [row] = await this.db
			.select({ role: projectMembers.role })
			.from(projectMembers)
			.where(and(eq(projectMembers.projectId, project), eq(projectMembers.userId, userId)));
		return row?.role;
	}

	async projectExists(project: ProjectId): Promise<boolean> {
		const rows = await this.db
			.select({ id: projects.id })
			.from(projects)
			.where(eq(projects.id, project));
		return rows.length > 0;
	}

	// 下面按 ID 查的几个方法自己也先判断格式（调用方已经判断过一次）：PostgreSQL 对不是 UUID 的字符串报错，
	// 一处漏判就是 500，所以不指望每个调用方都记得。
	async scenarioOwner(
		id: string,
		grantedTo: string | null,
	): Promise<{ projectId: ProjectId; sessionId: string | null; granted: boolean } | undefined> {
		if (!isUuid(id)) return undefined;
		if (grantedTo === null || !isUuid(grantedTo)) {
			const [row] = await this.db
				.select({ projectId: orchestrations.projectId, sessionId: orchestrations.sessionId })
				.from(orchestrations)
				.where(eq(orchestrations.id, id));
			return row && { ...row, granted: false };
		}
		const [row] = await this.db
			.select({
				projectId: orchestrations.projectId,
				sessionId: orchestrations.sessionId,
				grant: sessionScenarios.sessionId,
			})
			.from(orchestrations)
			.leftJoin(
				sessionScenarios,
				and(
					eq(sessionScenarios.orchestrationId, orchestrations.id),
					eq(sessionScenarios.sessionId, grantedTo),
				),
			)
			.where(eq(orchestrations.id, id));
		return (
			row && { projectId: row.projectId, sessionId: row.sessionId, granted: row.grant !== null }
		);
	}

	async projectOfRun(id: string): Promise<ProjectId | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.db
			.select({ projectId: runs.projectId })
			.from(runs)
			.where(eq(runs.id, id));
		return row?.projectId;
	}

	async runOwner(
		id: string,
	): Promise<{ projectId: ProjectId; sessionId: string | null } | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.db
			.select({ projectId: runs.projectId, sessionId: runs.sessionId })
			.from(runs)
			.where(eq(runs.id, id));
		return row;
	}

	async sessionOfRun(id: string): Promise<string | null | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.db
			.select({ sessionId: runs.sessionId })
			.from(runs)
			.where(eq(runs.id, id));
		return row === undefined ? undefined : row.sessionId;
	}

	async projectOfTask(id: string): Promise<ProjectId | undefined> {
		return (await this.taskAssignment(id))?.projectId;
	}

	async projectOfSession(id: string): Promise<ProjectId | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.db
			.select({ projectId: sessions.projectId })
			.from(sessions)
			.where(eq(sessions.id, id));
		return row?.projectId;
	}

	async taskAssignment(
		id: string,
	): Promise<{ projectId: ProjectId; agentName: string | null } | undefined> {
		if (!isUuid(id)) return undefined;
		const [row] = await this.db
			.select({ projectId: runs.projectId, agentName: tasks.agentName })
			.from(tasks)
			.innerJoin(runs, eq(runs.id, tasks.runId))
			.where(eq(tasks.id, id));
		return row;
	}

	async recordAdminWrite(write: AdminWrite): Promise<string> {
		const id = randomUUID();
		await this.db.insert(platformAdminActions).values({ id, ...write });
		return id;
	}

	async completeAdminWrite(
		id: string,
		status: number,
		done: AdminActionDone | undefined,
	): Promise<void> {
		await this.db
			.update(platformAdminActions)
			.set(done === undefined ? { status } : { status, done })
			.where(eq(platformAdminActions.id, id));
	}
}
