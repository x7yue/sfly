// 令牌（db/schema.ts 汇总所有表）。
import { sql } from "drizzle-orm";
import { check, index, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { agentCredentials } from "./agent-schema.js";
import { timestamptz } from "./columns.js";
import { projects, users } from "./identity-schema.js";

/**
 * 令牌的种类（ADR 0029「凭据」）：个人令牌属于用户，项目令牌属于项目，任务凭据属于一次任务尝试（#492）。
 * Agent 凭据不在这里：它有自己的表（`agent_credentials`）。
 */
export type ApiTokenKind = "personal" | "project" | "task";

/**
 * 令牌：命令行、API 客户端、自动化和任务里的 SDK 调用平台用的凭据。库里只存 SHA-256 哈希，
 * 原值只在签发时显示一次；`prefix` 是展示用的前缀（种类前缀加原值开头的几个字符），日志和列表里据此认出是哪一个。
 * 各种类用到的列由 `api_tokens_shape` 约束：
 * - 个人令牌：`user_id` 是所属用户，`project_id` 可选，限定在一个项目里；
 * - 项目令牌：`project_id` 是所属项目（服务账号），没有用户；
 * - 任务凭据：限本项目（`project_id`），属于一次任务尝试（`task_id` 是 `tasks.id`），没有用户。
 * `scopes` 是范围的名字（读、运行、编辑、发布、管理，由鉴权模块定，库里不约束：加范围不用迁移）。
 * 令牌只吊销（`revoked_at`），不物理删除：「经 …」按令牌的名称记在运行和场景版本上。
 */
export const apiTokens = pgTable(
	"api_tokens",
	{
		id: uuid("id").primaryKey(),
		kind: text("kind").$type<ApiTokenKind>().notNull(),
		name: text("name").notNull(),
		prefix: text("prefix").notNull(),
		tokenHash: text("token_hash").notNull(),
		userId: uuid("user_id").references(() => users.id),
		projectId: text("project_id")
			.$type<ProjectId>()
			.references(() => projects.id),
		taskId: uuid("task_id"),
		/**
		 * 签发人（项目令牌记它，个人令牌的签发人就是所属用户，不另记）：项目令牌是项目的服务账号，**不随签发人失效**
		 * （签发人被停用、移出项目之后照样有效，ADR 0029「用户、项目与角色」），但要记下是谁签发的，列表和审计里看得到。
		 * 空：不是项目令牌，或者是这一列加进来之前签发的。
		 */
		issuedByUserId: uuid("issued_by_user_id").references(() => users.id),
		/**
		 * 任务凭据派发时这条连接用的那一个 Agent 凭据（#492）：任务凭据只在**它**没被吊销时有效，不看「这个名字此刻有没有别的
		 * 有效凭据」（全部吊销之后再给同名的 Agent 签发一个新的，旧连接上发出去的任务凭据不能因此又被认）。空：不是任务凭据，
		 * 或者连接用的是旧方式（共享令牌、没有凭据，历史记录，#848 起不再产生）的，或者是这一列加进来之前派发的；这几种只看这台 Agent 有没有停用。
		 * 凭据行删除时任务凭据随它删除（不认）。
		 */
		agentCredentialId: uuid("agent_credential_id").references(() => agentCredentials.id, {
			onDelete: "cascade",
		}),
		scopes: text("scopes").array().notNull(),
		createdAt: timestamptz("created_at").notNull(),
		expiresAt: timestamptz("expires_at"),
		revokedAt: timestamptz("revoked_at"),
		lastUsedAt: timestamptz("last_used_at"),
	},
	(t) => [
		unique("api_tokens_hash").on(t.tokenHash),
		// 列出一个用户自己的令牌、一个项目的项目令牌。
		index("api_tokens_user").on(t.userId),
		index("api_tokens_project").on(t.projectId),
		// 任务结束时吊销它的凭据。
		index("api_tokens_task").on(t.taskId).where(sql`${t.taskId} is not null`),
		check("api_tokens_kind", sql`${t.kind} in ('personal', 'project', 'task')`),
		check(
			"api_tokens_agent_credential_task",
			sql`${t.agentCredentialId} is null or ${t.kind} = 'task'`,
		),
		check(
			"api_tokens_shape",
			sql`(${t.kind} = 'personal' and ${t.userId} is not null and ${t.taskId} is null)
				or (${t.kind} = 'project' and ${t.projectId} is not null and ${t.userId} is null and ${t.taskId} is null)
				or (${t.kind} = 'task' and ${t.projectId} is not null and ${t.taskId} is not null and ${t.userId} is null)`,
		),
	],
);
