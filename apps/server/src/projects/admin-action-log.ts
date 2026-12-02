// 平台管理员在一个项目里的写操作记录的读取（ADR 0029「用户、项目与角色」，#499）：项目设置页的「平台管理员的操作」。
// 记录由访问检查写（src/auth/access-guard.ts），建项目时授予别人第一位项目管理员的两条由 project-members.ts 写；这里只读。
// 「做了什么」（`done`，#1089）由写入的那一处做成之后填（`noteAdminDone`），请求结束时和状态码一起回填。
import type { AdminActionDone } from "@sfly/schema";
import { and, desc, eq, lt, or } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { type ProjectRole, platformAdminActions, users } from "../db/schema.js";
import type { ProjectId } from "./project-id.js";

export interface AdminActionRecord {
	id: string;
	at: Date;
	loginName: string;
	displayName: string;
	route: string;
	resourceKind: string;
	resourceId: string | null;
	tokenName: string | null;
	memberRole: ProjectRole | null;
	status: number | null;
	/** 做了什么（#1089）；没有时为 null。 */
	done: AdminActionDone | null;
}

/**
 * 分页游标：一页最早那条的时间（毫秒）和 ID，对外是不透明字符串。写法是时间的 36 进制数和 ID，中间用 `.` 隔开。
 * 记录的时间来自控制面的时钟（毫秒），库里存的就是这个精度，所以按毫秒比较不会漏掉、重复。
 */
export interface AdminActionCursor {
	atMs: number;
	id: string;
}

const CURSOR =
	/^(-?[0-9a-z]{1,11})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** Date 能表示的最大毫秒数。 */
const MAX_DATE_MS = 8.64e15;

export const encodeAdminActionCursor = (row: Pick<AdminActionRecord, "at" | "id">): string =>
	`${row.at.getTime().toString(36)}.${row.id}`;

/** 不是 {@link encodeAdminActionCursor} 编码出来的字符串时为 undefined。 */
export function decodeAdminActionCursor(cursor: string): AdminActionCursor | undefined {
	const match = CURSOR.exec(cursor);
	if (!match) return undefined;
	const atMs = Number.parseInt(match[1] as string, 36);
	if (Math.abs(atMs) > MAX_DATE_MS) return undefined;
	return { atMs, id: match[2] as string };
}

export class AdminActionLog {
	readonly #db: Db;

	constructor(deps: { db: Db }) {
		this.#db = deps.db;
	}

	/**
	 * 一页记录，从新到旧（时间相同时 ID 大的在前）；`more` 表示还有更早的。
	 * 游标要指着这个项目里的一条记录、时间也对得上（控制面给这个项目的某一页发出去的就是这样）：
	 * 格式对但改过时间或 ID、或者是别的项目的记录时为 undefined。记录只增不删，发出去的游标一直有效。
	 */
	async page(
		project: ProjectId,
		options: { before: AdminActionCursor | undefined; limit: number },
	): Promise<{ records: AdminActionRecord[]; more: boolean } | undefined> {
		const t = platformAdminActions;
		const before = options.before;
		if (before !== undefined) {
			const [named] = await this.#db
				.select({ at: t.at })
				.from(t)
				.where(and(eq(t.projectId, project), eq(t.id, before.id)));
			if (named?.at.getTime() !== before.atMs) return undefined;
		}
		const rows = await this.#db
			.select({
				id: t.id,
				at: t.at,
				loginName: users.loginName,
				displayName: users.displayName,
				route: t.route,
				resourceKind: t.resourceKind,
				resourceId: t.resourceId,
				tokenName: t.tokenName,
				memberRole: t.memberRole,
				status: t.status,
				done: t.done,
			})
			.from(t)
			.innerJoin(users, eq(users.id, t.userId))
			.where(
				and(
					eq(t.projectId, project),
					before === undefined
						? undefined
						: or(
								lt(t.at, new Date(before.atMs)),
								and(eq(t.at, new Date(before.atMs)), lt(t.id, before.id)),
							),
				),
			)
			.orderBy(desc(t.at), desc(t.id))
			.limit(options.limit + 1);
		return { records: rows.slice(0, options.limit), more: rows.length > options.limit };
	}
}
