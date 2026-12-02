// 用户、项目、成员、登录和平台管理员的操作记录（db/schema.ts 汇总所有表）。
import type { AdminActionDone } from "@sfly/schema";
import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { timestamptz } from "./columns.js";

/**
 * 用户：平台本地的账号。登录名的字符集不含连字符（开发 Agent 的名字 `dev-<登录名>-<主机>` 靠这一点没有歧义）：
 * 小写字母、数字、下划线，长度 1–32，由库里的约束保证。显示名不受限制。
 * 密码哈希是 `crypto.scrypt` 的存储串（盐和参数写在串里，#490）；只靠外部身份登录的用户没有密码，但两者至少有一个。
 * 外部身份留给以后接反向代理头或 OIDC（不用再迁移）。停用的用户登录、令牌和他发起的会话全部立即失效。
 */
export const users = pgTable(
	"users",
	{
		id: uuid("id").primaryKey(),
		loginName: text("login_name").notNull(),
		displayName: text("display_name").notNull(),
		passwordHash: text("password_hash"),
		/** 停用的时间；没有停用为空。 */
		disabledAt: timestamptz("disabled_at"),
		/** 平台管理员：建项目、管理账号、维护公共项目，并在每个项目里拥有项目管理员的权限。 */
		isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
		externalIdentity: text("external_identity"),
		createdAt: timestamptz("created_at").notNull(),
	},
	(t) => [
		unique("users_login_name").on(t.loginName),
		uniqueIndex("users_external_identity")
			.on(t.externalIdentity)
			.where(sql`${t.externalIdentity} is not null`),
		check("users_login_name_format", sql`${t.loginName} ~ '^[a-z0-9_]{1,32}$'`),
		check(
			"users_can_authenticate",
			sql`${t.passwordHash} is not null or ${t.externalIdentity} is not null`,
		),
	],
);

/**
 * 项目：平台的顶层租户（ADR 0029）。标识不可修改（小写字母、数字、连字符，出现在路径里），所以它就是主键，
 * 其余表的 `project_id` 直接存它；显示名可以修改。迁移时建两个：默认项目 `default` 和公共项目 `public`。
 */
export const projects = pgTable(
	"projects",
	{
		id: text("id").$type<ProjectId>().primaryKey(),
		displayName: text("display_name").notNull(),
		createdAt: timestamptz("created_at").notNull(),
		/**
		 * 这个项目的工作台：一台 Agent 的名字（ADR 0027、#549），没有登记为空。助手的会话在这台 Agent 上做事；
		 * 部署里**任何一个项目**登记了工作台，控制面就只接受 Agent 凭据（共享令牌和没有凭据的连接都拒绝，
		 * ADR 0029「迁移与过渡」）。登记在 `PUT /projects/:project/workbench`（`ProjectWorkbench.register`），
		 * 不加外键：Agent 的行在它第一次连上时才有，登记之后 Agent 可以离线、被停用，这些由会话的就绪状态说明。
		 */
		workbenchAgent: text("workbench_agent"),
	},
	(t) => [check("projects_id_format", sql`${t.id} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`)],
);

/** 成员的角色：每种角色是固定的一组范围（ADR 0029 的范围表），检查只看范围，不看角色名。 */
export type ProjectRole = "read_only" | "editor" | "project_admin";

/** 成员：一个用户在一个项目里的身份，带一种角色。 */
export const projectMembers = pgTable(
	"project_members",
	{
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id),
		role: text("role").$type<ProjectRole>().notNull(),
		createdAt: timestamptz("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.userId] }),
		// 一个用户在哪些项目里。
		index("project_members_user").on(t.userId),
		check("project_members_role", sql`${t.role} in ('read_only', 'editor', 'project_admin')`),
	],
);

/**
 * 登录：控制台登录后发的 Cookie（#490）。库里只存 Cookie 的哈希；空闲超过 `idle_expires_at` 失效，
 * 每次使用往后顺延（写得多频繁由 #490 定，`last_used_at` 供节流）。注销（含「注销自己全部的登录」）记 `revoked_at`。
 * 「登录」这个词只指这个；助手的对话叫「会话」。
 */
export const logins = pgTable(
	"logins",
	{
		id: uuid("id").primaryKey(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id),
		cookieHash: text("cookie_hash").notNull(),
		createdAt: timestamptz("created_at").notNull(),
		lastUsedAt: timestamptz("last_used_at").notNull(),
		idleExpiresAt: timestamptz("idle_expires_at").notNull(),
		revokedAt: timestamptz("revoked_at"),
	},
	(t) => [unique("logins_cookie_hash").on(t.cookieHash), index("logins_user").on(t.userId)],
);

/**
 * 平台管理员在自己不是成员的项目里做的写操作（ADR 0029「用户、项目与角色」）：谁、什么时候、调用了什么、作用在哪个资源上。
 * 平台管理员在每个项目里都有项目管理员的权限，这是「另一个项目读不到」的例外，拦不住，所以对项目透明：项目的成员看得到
 * （`GET /projects/:project/admin-actions`，项目设置页）。记录由契约路由的访问检查一处写（src/auth/access-guard.ts），不靠各接口自己记；唯一的例外是建项目时把别人设成
 * 第一位项目管理员（src/projects/project-members.ts 的 `create`，那时项目还不存在，访问检查记不了）。先于处理函数写下，
 * 请求没做成（400、404、409…）也留着，靠 `status` 区分：请求结束时回填响应的状态码，进程在两者之间退出的留空，
 * 表示结果未知。只记写操作：他不是成员的项目里的写，以及他是成员、但这次写要靠平台管理员的权限才通过（他的角色没有这个范围）
 * 的写；角色本来就够的写、所有读操作都不记。`member_role` 区分这两种：不是成员为空，是成员记当时的角色
 * （不记成员的写，管理员先给自己加一个只读成员，之后的写就不留痕迹了）。
 */
export const platformAdminActions = pgTable(
	"platform_admin_actions",
	{
		id: uuid("id").primaryKey(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id),
		at: timestamptz("at").notNull(),
		/** 契约里的方法和路径模板（`POST /orchestrations/:id/versions`），不是请求的实际地址。 */
		route: text("route").notNull(),
		/** 请求定位到的资源的类别（契约的 `resource.kind`）和定位它的值（路径参数、查询参数或请求体字段的值；列表和新建没有）。 */
		resourceKind: text("resource_kind").notNull(),
		resourceId: text("resource_id"),
		/** 经哪个令牌（令牌的名称）；用登录 Cookie 的为空。 */
		tokenName: text("token_name"),
		/** 他这时在这个项目里的角色；不是成员为空。 */
		memberRole: text("member_role").$type<ProjectRole>(),
		/**
		 * 响应的状态码，请求结束时回填（先记、记不上整个请求就失败，所以不会漏记；这一列在处理函数之后才写）。
		 * 只有 2xx、3xx、4xx 说明了结果；**空和 5xx 都按「结果未知」看待**：
		 * - 空：请求还在处理；进程在写这一列之前退出了；客户端在响应发出之前断开了（`onResponse` 不触发）；回填本身失败了（只记日志）。
		 * - 5xx：处理函数出错了，但出错之前可能已经做成了一部分，不等于没做成。
		 */
		status: integer("status"),
		/**
		 * 做了什么（契约的 `AdminActionDone`，#1089）：写入的那一处做成之后算好，请求结束时和状态码一起回填；只有几种写有，
		 * 别的写、这一列之前的记录、没做成的都是空。
		 */
		done: jsonb("done").$type<AdminActionDone>(),
	},
	(t) => [
		index("platform_admin_actions_project").on(t.projectId, t.at),
		check(
			"platform_admin_actions_member_role",
			sql`${t.memberRole} in ('read_only', 'editor', 'project_admin')`,
		),
	],
);
