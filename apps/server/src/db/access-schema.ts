// 令牌、会话授权的场景、Agent、飞书机器人，和待批准的操作（db/schema.ts 汇总所有表）。
import type { ApprovableKind, OperationSummary, PendingOperationStatus } from "@sfly/schema";
import { sql } from "drizzle-orm";
import {
	bigint,
	check,
	foreignKey,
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

import { agentCredentials, agents } from "./agent-schema.js";
import { bytea, timestamptz } from "./columns.js";
import { feishuBots } from "./feishu-schema.js";
import { projects, users } from "./identity-schema.js";
import { orchestrations } from "./orchestration-schema.js";
import { sessions } from "./session-schema.js";

/**
 * 会话的勾选（#495）：这个会话可以改的场景、可以用的 Agent、可以发消息的飞书机器人，各一张小表。都带 `project_id`，
 * 用组合外键保证勾选的东西和会话在同一个项目里（数据库这一层就挡住跨项目）；会话删除时一起删。发起人建会话时写、之后只有发起人能改
 * （`PUT /sessions/:id/grants`，整份替换，会话结束后不能改：表里就是结束那一刻的勾选）。
 * 不放进一张「种类 + 文字目标」的通用表：那样没有外键，跨项目和悬空的引用全靠代码。
 *
 * 场景的勾选：会话令牌能改这些场景（加上它自己建的，`orchestrations.session_id`），访问检查按它判断。场景不物理删除。
 */
export const sessionScenarios = pgTable(
	"session_scenarios",
	{
		sessionId: uuid("session_id").notNull(),
		projectId: text("project_id").$type<ProjectId>().notNull(),
		orchestrationId: uuid("orchestration_id").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sessionId, t.orchestrationId] }),
		foreignKey({
			name: "session_scenarios_session_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("cascade"),
		foreignKey({
			name: "session_scenarios_orchestration_fk",
			columns: [t.orchestrationId, t.projectId],
			foreignColumns: [orchestrations.id, orchestrations.projectId],
		}),
		// 「谁正在改这个场景」（场景视图的 `editing_sessions`）按场景找勾选了它的会话。
		index("session_scenarios_orchestration").on(t.orchestrationId),
	],
);

/** 会话勾选的 Agent（#495）：触发准入只用这些（后续的任务接上）。Agent 删除时勾选跟着没。 */
export const sessionAgents = pgTable(
	"session_agents",
	{
		sessionId: uuid("session_id").notNull(),
		projectId: text("project_id").$type<ProjectId>().notNull(),
		agentName: text("agent_name").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sessionId, t.agentName] }),
		foreignKey({
			name: "session_agents_session_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("cascade"),
		foreignKey({
			name: "session_agents_agent_fk",
			columns: [t.agentName, t.projectId],
			foreignColumns: [agents.name, agents.projectId],
		}).onDelete("cascade"),
		// 删 Agent 时数据库按它找要一起删的勾选。
		index("session_agents_agent").on(t.agentName),
	],
);

/** 会话勾选的飞书机器人（#495）：会话触发的运行只往这些机器人发消息（后续的任务接上）。机器人删除时勾选跟着没。 */
export const sessionFeishuBots = pgTable(
	"session_feishu_bots",
	{
		sessionId: uuid("session_id").notNull(),
		projectId: text("project_id").$type<ProjectId>().notNull(),
		botName: text("bot_name").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sessionId, t.botName] }),
		foreignKey({
			name: "session_feishu_bots_session_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("cascade"),
		foreignKey({
			name: "session_feishu_bots_bot_fk",
			columns: [t.botName, t.projectId],
			foreignColumns: [feishuBots.name, feishuBots.projectId],
		}).onDelete("cascade"),
		// 删机器人时数据库按它找要一起删的勾选。
		index("session_feishu_bots_bot").on(t.botName),
	],
);

/**
 * 令牌的种类（ADR 0029「凭据」）：个人令牌属于用户，项目令牌属于项目，会话令牌属于一个会话（#495），
 * 任务凭据属于一次任务尝试（#492）。会话令牌和任务凭据的种类先留出来，签发它们的任务再加。
 * Agent 凭据不在这里：它有自己的表（`agent_credentials`）。
 */
export type ApiTokenKind = "personal" | "project" | "session" | "task";

/**
 * 令牌：命令行、API 客户端、自动化、助手会话和任务里的 SDK 调用平台用的凭据。库里只存 SHA-256 哈希，
 * 原值只在签发时显示一次；`prefix` 是展示用的前缀（种类前缀加原值开头的几个字符），日志和列表里据此认出是哪一个。
 * 各种类用到的列由 `api_tokens_shape` 约束：
 * - 个人令牌：`user_id` 是所属用户，`project_id` 可选，限定在一个项目里；
 * - 项目令牌：`project_id` 是所属项目（服务账号），没有用户；
 * - 会话令牌：代发起人（`user_id`）、限一个项目（`project_id`）、属于一个会话（`session_id`，外键到 `sessions`）；
 * - 任务凭据：限本项目（`project_id`），属于一次任务尝试（`task_id` 是 `tasks.id`），没有用户。
 * `scopes` 是范围的名字（读、运行、编辑、会话构建、发布、管理，由鉴权模块定，库里不约束：加范围不用迁移）。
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
		sessionId: uuid("session_id"),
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
		 * 或者连接用的是旧方式（共享令牌、没有凭据）的，或者是这一列加进来之前派发的；这几种只看这台 Agent 有没有停用。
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
		// 会话令牌属于一个会话，并且和它在同一个项目里：令牌的项目恒等于会话的项目（组合外键，#547）。会话删除时令牌随它删除。
		// 两列任一为空时不检查（别的种类的令牌没有会话）；会话令牌的两列都不为空由下面的 `api_tokens_shape` 保证。
		foreignKey({
			name: "api_tokens_session_project_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("cascade"),
		// 列出一个用户自己的令牌、一个项目的项目令牌。
		index("api_tokens_user").on(t.userId),
		index("api_tokens_project").on(t.projectId),
		// 任务结束时吊销它的凭据。
		index("api_tokens_task").on(t.taskId).where(sql`${t.taskId} is not null`),
		// 每一轮开始、结束时按会话吊销它还有效的会话令牌（#547，在会话那一行的行锁下做）：令牌只吊销、不删除，每一轮一行，
		// 没有它这条更新要顺序扫整张表。
		index("api_tokens_session").on(t.sessionId).where(sql`${t.sessionId} is not null`),
		check("api_tokens_kind", sql`${t.kind} in ('personal', 'project', 'session', 'task')`),
		check(
			"api_tokens_agent_credential_task",
			sql`${t.agentCredentialId} is null or ${t.kind} = 'task'`,
		),
		check(
			"api_tokens_shape",
			sql`(${t.kind} = 'personal' and ${t.userId} is not null and ${t.sessionId} is null and ${t.taskId} is null)
				or (${t.kind} = 'project' and ${t.projectId} is not null and ${t.userId} is null and ${t.sessionId} is null and ${t.taskId} is null)
				or (${t.kind} = 'session' and ${t.userId} is not null and ${t.projectId} is not null and ${t.sessionId} is not null and ${t.taskId} is null)
				or (${t.kind} = 'task' and ${t.projectId} is not null and ${t.taskId} is not null and ${t.userId} is null and ${t.sessionId} is null)`,
		),
	],
);

/**
 * 待批准的操作（#496，ADR 0029「助手会话」）：会话令牌越权、可以批准的写请求，存成一条等人批准；批准后控制面以批准人的身份把原请求
 * 重新走一遍同一条路由（`src/pending-operations/`），结果记在这里。状态只往前走（`pending → executing → succeeded | failed`，
 * `pending → rejected | expired | void`），每次转移都是带「前一个状态」条件的更新，两个人同时批准只有一个生效。
 * 同一个会话里待批准的请求不重复（`request_hash` 的部分唯一索引）；每个会话待批准的不超过 `PENDING_OPERATIONS_PER_SESSION` 条。
 */
export const pendingOperations = pgTable(
	"pending_operations",
	{
		id: uuid("id").primaryKey(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		sessionId: uuid("session_id").notNull(),
		/** 发起人：会话的发起人（会话令牌的用户）。 */
		requestedByUserId: uuid("requested_by_user_id")
			.notNull()
			.references(() => users.id),
		/** 可以批准的哪一种（`APPROVABLE_KINDS`）。 */
		kind: text("kind").$type<ApprovableKind>().notNull(),
		/** 原请求：方法、实际的路径（含查询参数）。 */
		method: text("method").notNull(),
		path: text("path").notNull(),
		/**
		 * JSON 请求体的密文（没有请求体为空）：请求里可能带着 secret 的原值（业务层还没检查），所以和项目密钥一样用钥匙文件加密
		 * （`secrets/seal.ts`，附加数据是 `pending_operations:<id>`），库里没有明文。
		 */
		bodySealed: bytea("body_sealed"),
		/** 接口的路径模板（`POST /orchestrations/:id/versions`）和路径参数：批准执行的票据只认这个接口和这些参数。 */
		route: text("route").notNull(),
		params: jsonb("params").$type<Record<string, string>>().notNull(),
		/**
		 * 上传的归档的大小（字节）：发布正式版本（`publish`）的请求体不进库，按流写在数据目录的 `pending-operations/<id>.sflypkg`
		 * （`pending-operations/archives.ts`），批准后原样当请求体重放；其余种类为空。
		 */
		archiveSize: bigint("archive_size", { mode: "number" }),
		/**
		 * 请求的摘要（`pending-operations/summary.ts`，契约的 `OperationSummary` 去掉 `none`）：存的时候按接口算好；只写改了哪里，
		 * 不含参数、输入、设置的值，可以明文存、原样返回。为空是这类操作没有摘要，或者是有摘要之前存下的。
		 */
		summary: jsonb("summary").$type<Exclude<OperationSummary, { state: "none" }>>(),
		/**
		 * 「用没勾选的 Agent」（`kind = 'agent'`）要放开的 Agent 的名字：批准后重放的触发在会话的勾选之外只多用这几台。名字不是取自
		 * secret 参数的值（那样的不能批准），可以明文存。其余种类为空。
		 */
		approvedAgents: text("approved_agents").array(),
		/**
		 * 方法、路径和请求体的 HMAC（钥匙文件派生的钥匙）：同一个会话重复提交完全相同的请求认出来；执行前再核对一次。
		 * 用 HMAC 不用普通哈希：请求体里可能有短的 secret 值，普通哈希可以拿候选值去试。
		 */
		requestHash: text("request_hash").notNull(),
		/** 为什么越权（访问检查当时的说法）。 */
		reason: text("reason").notNull(),
		status: text("status").$type<PendingOperationStatus>().notNull(),
		createdAt: timestamptz("created_at").notNull(),
		/** 批准或拒绝的人；会话结束、作废的为空。 */
		decidedByUserId: uuid("decided_by_user_id").references(() => users.id),
		decidedAt: timestamptz("decided_at"),
		/**
		 * 执行的结果：原请求的状态码。响应本身不存（批准的响应里原样返回一次）：存下的响应是批准那一刻的打码，之后规则变了
		 * （参数改成 secret……）也不会再打，成了绕过此刻打码的旧副本。失败的说明在 `outcome`。
		 */
		resultStatus: integer("result_status"),
		/** 失败、作废、失效的原因。 */
		outcome: text("outcome"),
	},
	(t) => [
		foreignKey({
			name: "pending_operations_session_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("cascade"),
		uniqueIndex("pending_operations_same_request")
			.on(t.sessionId, t.requestHash)
			.where(sql`${t.status} = 'pending'`),
		index("pending_operations_session").on(t.sessionId, t.createdAt),
		index("pending_operations_project").on(t.projectId, t.createdAt),
		check(
			"pending_operations_kind",
			sql`${t.kind} in ('scenario', 'cancel_run', 'agent', 'publish')`,
		),
		check(
			"pending_operations_status",
			sql`${t.status} in ('pending', 'executing', 'succeeded', 'failed', 'rejected', 'expired', 'void')`,
		),
	],
);
