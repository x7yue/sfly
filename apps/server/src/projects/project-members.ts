// 项目和成员（ADR 0029「用户、项目与角色」，#499）：建项目、列出一个人能进的项目、改显示名、成员的列出和增删改。
// 不依赖 Fastify：路由（src/http/project-routes.ts）已经过了访问检查（项目存在、范围够、凭据是人），这里只管数据和规则。
//
// **最后一位项目管理员**：移除或降级之后项目里没有项目管理员了就拒绝（项目没人能管理成员、令牌、Agent）。检查和修改在同一个事务里，
// 先锁项目的行（`FOR UPDATE`）：同一个项目的成员修改一个一个来，两位管理员同时把对方降级不会都成功，数到的人数就是修改时的人数。
// 平台管理员不算进去（他不是成员时不在成员表里），项目已经没有管理员时（例如库里改过）他照常能加回一位：加人和升级不受这条限制。
//
// **移出立即生效**：请求每次重读角色；已经打开的事件流靠移出时的广播（`RevocationBus` 的 `membership`）马上关，
// 库被直接改了（收不到广播）时由定期重新检查（src/sse/stream-recheck.ts）在间隔内关。降级不关流：每种角色都能读。

import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { RevocationBus } from "../auth/revocations.js";
import { effectiveScopes, type Scope, userScopes } from "../auth/scopes.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import {
	apiTokens,
	type ProjectRole,
	platformAdminActions,
	projectMembers,
	projects,
	users,
} from "../db/schema.js";
import { limitWriteLockWait } from "../db/write-waits.js";
import type { ProjectId } from "./project-id.js";

/** 一个人能进的一个项目，和他在里面的角色、此刻的范围。 */
export interface ProjectEntry {
	id: ProjectId;
	displayName: string;
	role: ProjectRole | null;
	scopes: Scope[];
}

export interface MemberRecord {
	userId: string;
	loginName: string;
	displayName: string;
	role: ProjectRole;
	disabled: boolean;
	joinedAt: Date;
}

export type MemberChange =
	| { ok: true; member: MemberRecord }
	| { ok: false; reason: "user_not_found" | "member_not_found" | "last_project_admin" };

/** 加成员或改角色的结果：做成时另带他原来的角色（原来不是成员为 null），平台管理员的操作记录据此写「加了」还是「改了」（#1089）。 */
export type MemberPut =
	| { ok: true; member: MemberRecord; previous: ProjectRole | null }
	| Extract<MemberChange, { ok: false }>;

/** 发起列项目请求的人：用户，以及他用的个人令牌（登录 Cookie 没有）。 */
export interface Requester {
	user: { id: string; isPlatformAdmin: boolean };
	tokenId: string | null;
}

export class ProjectMembership {
	readonly #db: Db;
	readonly #clock: Clock;
	readonly #revocations: RevocationBus | undefined;

	constructor(deps: { db: Db; clock: Clock; revocations?: RevocationBus }) {
		this.#db = deps.db;
		this.#clock = deps.clock;
		this.#revocations = deps.revocations;
	}

	/**
	 * 一个人能进的项目（按标识排序）：他是成员的；平台管理员看到全部。用个人令牌时范围是令牌的范围和角色的交集，
	 * 令牌限定了项目就只列那一个（和访问检查同一个算法：`effectiveScopes`、`userScopes`）。
	 */
	async listFor({ user, tokenId }: Requester): Promise<ProjectEntry[]> {
		let granted: readonly string[] | undefined;
		let limit: ProjectId | null = null;
		if (tokenId !== null) {
			const [token] = await this.#db
				.select({ scopes: apiTokens.scopes, project: apiTokens.projectId })
				.from(apiTokens)
				.where(eq(apiTokens.id, tokenId));
			if (token === undefined) return [];
			granted = token.scopes;
			limit = token.project;
		}
		const rows = await this.#db
			.select({ id: projects.id, displayName: projects.displayName, role: projectMembers.role })
			.from(projects)
			.leftJoin(
				projectMembers,
				and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, user.id)),
			)
			.where(limit === null ? undefined : eq(projects.id, limit))
			.orderBy(asc(projects.id));
		return rows
			.filter((row) => user.isPlatformAdmin || row.role !== null)
			.map((row) => ({
				id: row.id,
				displayName: row.displayName,
				role: row.role,
				scopes: effectiveScopes(userScopes(user, row.role), granted),
			}));
	}

	/**
	 * 建项目，同时把 `admin`（登录名；不给是建的人自己）加成它的项目管理员：项目从一开始就有人管。
	 * 标识重复（含默认项目、公共项目）是 `project_exists`；没有这个登录名的用户是 `user_not_found`，项目不建。
	 *
	 * 第一位管理员是别人时，建的人（平台管理员）不是这个项目的成员：建项目和授予管理员都是他在别人的项目里的写，
	 * 记进 `platform_admin_actions`（项目的成员在记录页看得到）。访问检查记不了（建项目是账号类接口，那时项目还不存在），
	 * 所以在这里和建项目同一个事务里记，状态直接是 201（事务提交了就是做成了）。第一位管理员是自己时他就是成员，不记。
	 */
	async create(input: {
		id: ProjectId;
		displayName: string;
		admin: string | undefined;
		creator: { userId: string; tokenName: string | null };
	}): Promise<{ ok: true } | { ok: false; reason: "project_exists" | "user_not_found" }> {
		return this.#db.transaction(async (tx) => {
			const [admin] = await tx
				.select({ id: users.id, loginName: users.loginName })
				.from(users)
				.where(
					input.admin === undefined
						? eq(users.id, input.creator.userId)
						: eq(users.loginName, input.admin),
				);
			if (admin === undefined) return { ok: false, reason: "user_not_found" };
			const now = this.#clock.now();
			const [created] = await tx
				.insert(projects)
				.values({ id: input.id, displayName: input.displayName, createdAt: now })
				.onConflictDoNothing()
				.returning({ id: projects.id });
			if (created === undefined) return { ok: false, reason: "project_exists" };
			await tx
				.insert(projectMembers)
				.values({ projectId: input.id, userId: admin.id, role: "project_admin", createdAt: now });
			if (admin.id !== input.creator.userId) {
				const action = {
					projectId: input.id,
					userId: input.creator.userId,
					at: now,
					route: "POST /projects",
					tokenName: input.creator.tokenName,
					memberRole: null,
					status: 201,
				};
				await tx.insert(platformAdminActions).values([
					{
						...action,
						id: randomUUID(),
						resourceKind: "project",
						resourceId: input.id,
						done: { kind: "project_created", display_name: input.displayName },
					},
					{
						...action,
						id: randomUUID(),
						resourceKind: "member",
						resourceId: admin.id,
						done: { kind: "member_added", login_name: admin.loginName, role: "project_admin" },
					},
				]);
			}
			return { ok: true };
		});
	}

	/** 改显示名，返回改之后的和改之前的（`previous`，「平台管理员的操作」写改名用）；项目不存在返回 undefined。 */
	async rename(
		project: ProjectId,
		displayName: string,
	): Promise<{ displayName: string; previous: string } | undefined> {
		return this.#db.transaction(async (tx) => {
			await limitWriteLockWait(this.#db, tx);
			const [before] = await tx
				.select({ displayName: projects.displayName })
				.from(projects)
				.where(eq(projects.id, project))
				.for("update");
			if (before === undefined) return undefined;
			const [row] = await tx
				.update(projects)
				.set({ displayName })
				.where(eq(projects.id, project))
				.returning({ displayName: projects.displayName });
			return row && { displayName: row.displayName, previous: before.displayName };
		});
	}

	/** 项目的成员，按登录名排序。 */
	async members(project: ProjectId): Promise<MemberRecord[]> {
		return memberRows(this.#db, project);
	}

	/** 把用户加进项目或改他的角色（幂等）。降级最后一位项目管理员拒绝。 */
	async put(project: ProjectId, loginName: string, role: ProjectRole): Promise<MemberPut> {
		return this.#db.transaction(async (tx) => {
			await limitWriteLockWait(this.#db, tx);
			await lockProject(tx, project);
			const [user] = await tx
				.select({ id: users.id })
				.from(users)
				.where(eq(users.loginName, loginName));
			if (user === undefined) return { ok: false, reason: "user_not_found" };
			if (role !== "project_admin" && (await isLastAdmin(tx, project, user.id))) {
				return { ok: false, reason: "last_project_admin" };
			}
			// 项目那一行锁着（`lockProject`），读到的原来的角色在这个事务里不会被别人改。
			const [was] = await tx
				.select({ role: projectMembers.role })
				.from(projectMembers)
				.where(and(eq(projectMembers.projectId, project), eq(projectMembers.userId, user.id)));
			await tx
				.insert(projectMembers)
				.values({ projectId: project, userId: user.id, role, createdAt: this.#clock.now() })
				.onConflictDoUpdate({
					target: [projectMembers.projectId, projectMembers.userId],
					set: { role },
				});
			const [member] = await memberRows(tx, project, user.id);
			if (member === undefined) throw new Error("加成员之后读不到这一行");
			return { ok: true, member, previous: was?.role ?? null };
		});
	}

	/**
	 * 把成员移出项目。移除最后一位项目管理员拒绝。移除之后广播（他不是平台管理员时：平台管理员在每个项目里都能读）：
	 * 他在这个项目里打开的事件流关掉（#499）。请求本来就每次重读角色，下一个请求起就是 404。
	 */
	async remove(project: ProjectId, loginName: string): Promise<MemberChange> {
		const outcome = await this.#remove(project, loginName);
		if (outcome.ok && this.#revocations !== undefined) {
			const [user] = await this.#db
				.select({ admin: users.isPlatformAdmin })
				.from(users)
				.where(eq(users.id, outcome.member.userId));
			if (user?.admin !== true) {
				this.#revocations.emit({ type: "membership", project, userId: outcome.member.userId });
			}
		}
		return outcome;
	}

	async #remove(project: ProjectId, loginName: string): Promise<MemberChange> {
		return this.#db.transaction(async (tx) => {
			await limitWriteLockWait(this.#db, tx);
			await lockProject(tx, project);
			const [member] = (await memberRows(tx, project)).filter((m) => m.loginName === loginName);
			if (member === undefined) return { ok: false, reason: "member_not_found" };
			if (await isLastAdmin(tx, project, member.userId)) {
				return { ok: false, reason: "last_project_admin" };
			}
			await tx
				.delete(projectMembers)
				.where(
					and(eq(projectMembers.projectId, project), eq(projectMembers.userId, member.userId)),
				);
			return { ok: true, member };
		});
	}
}

/** 锁住项目的行：同一个项目的成员修改排队做（见文件头）。 */
async function lockProject(tx: Tx, project: ProjectId): Promise<void> {
	await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, project)).for("update");
}

/** 这个用户是不是项目里唯一的项目管理员（在锁住项目之后调用）。 */
async function isLastAdmin(tx: Tx, project: ProjectId, userId: string): Promise<boolean> {
	const admins = await tx
		.select({ userId: projectMembers.userId })
		.from(projectMembers)
		.where(
			and(
				eq(projectMembers.projectId, project),
				eq(projectMembers.role, "project_admin" satisfies ProjectRole),
			),
		);
	return admins.length === 1 && admins[0]?.userId === userId;
}

async function memberRows(
	db: Db | Tx,
	project: ProjectId,
	userId?: string,
): Promise<MemberRecord[]> {
	const rows = await db
		.select({
			userId: users.id,
			loginName: users.loginName,
			displayName: users.displayName,
			role: projectMembers.role,
			disabledAt: users.disabledAt,
			joinedAt: projectMembers.createdAt,
		})
		.from(projectMembers)
		.innerJoin(users, eq(users.id, projectMembers.userId))
		.where(
			and(
				eq(projectMembers.projectId, project),
				userId === undefined ? undefined : eq(projectMembers.userId, userId),
			),
		)
		.orderBy(asc(users.loginName));
	return rows.map(({ disabledAt, ...row }) => ({
		...row,
		disabled: disabledAt !== null,
	}));
}
