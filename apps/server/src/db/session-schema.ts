// 会话和会话事件（db/schema.ts 汇总所有表）。
import type { SessionStatus } from "@sfly/schema";
import { sql } from "drizzle-orm";
import {
	bigint,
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
import { projects, users } from "./identity-schema.js";

/**
 * 助手会话（GLOSSARY「会话」，ADR 0027）：用户和助手围绕一件事的一次对话，属于一个项目（竖切里都是 `default`）。
 * `status` 一次写全（`idle` 空闲、`running` 在做、`queued` 排队中、`ended` 已结束），骨架的竖切只用前两个；
 * 同一个项目同一时刻只跑一轮：每个项目至多一个 `running` 的会话（`sessions_one_running_per_project`），
 * 并发的两个「开始一轮」只有一个能写成功。`title` 是第一句话的前 60 个字（看起来的字，超过时末尾加「…」，截法见 `titleOf`；之前创建的会话不迁移）；`created_by` 是发起人的昵称，
 * `created_by_user_id` 是发起人的用户（#494 之前的请求可能没有用户，#547 起建会话要有用户）。
 * `last_activity_at` 是最近一次活动（新建、发话、事件落库）。
 */
export const sessions = pgTable(
	"sessions",
	{
		id: uuid("id").primaryKey(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		title: text("title").notNull(),
		status: text("status").$type<SessionStatus>().notNull(),
		createdBy: text("created_by").notNull(),
		createdByUserId: uuid("created_by_user_id").references(() => users.id),
		createdAt: timestamptz("created_at").notNull(),
		/** 最近一次有动静的时间：用控制面的时钟记（不是助手服务盖的事件时间，它的时钟偏了也不影响兜底判断）。 */
		lastActivityAt: timestamptz("last_activity_at").notNull(),
		/**
		 * 最近一次开始的轮次（`turn_started` 的条数）：在做时就是正在做的那一轮。和「改成在做、写 `user_message`、写
		 * `turn_started`」在同一个事务里加一；助手服务发来的事件要带这个轮次才收，控制面结束一轮时也按它核对。
		 */
		currentTurn: integer("current_turn").notNull().default(0),
		/**
		 * 开始排队的时间（#544）：排队中（`queued`）的会话一定有；在做（`running`）的会话在**这一轮正在停止时用户又说了话**
		 * 的话也有（这句话排在这一轮后面，这一轮的结局写下之后会话改成 `queued`、保留这个时间）；其余为 null。同一个项目里
		 * 排队的会话按它先后轮流开始（最早的先开始，同一时刻的按 ID，按说话的时刻排，不插队），控制面记的时间，不是助手服务盖的。
		 */
		queuedAt: timestamptz("queued_at"),
		/** 「联调时可以使用项目密钥」（#497）：人勾选；没勾选时会话令牌触发的运行不解析 secret 参数。 */
		useProjectSecrets: boolean("use_project_secrets").notNull().default(false),
		/**
		 * 这个会话在工作台上的工作区目录（#1134，ADR 0035）：新建的会话是 `/work/sessions/<会话 ID>`，每一轮交给助手服务的
		 * `workbench.workdir` 就是它。null 是升级前建的会话：它们继续用共用的 `/work`（见 `sessionWorkdir`）。
		 */
		workdir: text("workdir"),
	},
	(t) => [
		check("sessions_current_turn", sql`${t.currentTurn} >= 0`),
		// 排队中的会话一定有排队时间；有排队时间的只有排队中的和在做的（停止途中说了话），空闲、已结束的没有。
		check(
			"sessions_queued_at",
			sql`(${t.queuedAt} is null and ${t.status} <> 'queued') or (${t.queuedAt} is not null and ${t.status} in ('queued', 'running'))`,
		),
		// 一个项目里排队的会话，最早的在前（轮到谁开始、排第几）。
		index("sessions_project_queue")
			.on(t.projectId, t.queuedAt, t.id)
			.where(sql`${t.queuedAt} is not null`),
		// 会话令牌的组合外键（`api_tokens(session_id, project_id)`）指向它：令牌的项目恒等于它所属会话的项目。
		unique("sessions_id_project").on(t.id, t.projectId),
		// 一个项目的会话列表，最近活动在前。
		index("sessions_project_activity").on(t.projectId, t.lastActivityAt),
		uniqueIndex("sessions_one_running_per_project")
			.on(t.projectId)
			.where(sql`${t.status} = 'running'`),
		check("sessions_status", sql`${t.status} in ('idle', 'running', 'queued', 'ended')`),
	],
);

/**
 * 会话的持久事件（ADR 0027，类型在 `@sfly/schema` 的 `sessions.ts`）：只存持久的那几类，文字增量、工具的输出、
 * 思考、排队状态、快照只推不存。`seq` 是会话内序号，从 1 起，严格递增、不重复（控制面在同一个事务里锁住会话那一行
 * 再取下一个，src/sessions/session-store.ts）；`payload` 是事件里除 `type` 以外的字段；`created_at` 是事件产生的时间
 * （助手服务产生的由它盖时间，控制面自己产生的用控制面的时钟，#538），不是落库的时间。
 * 会话删除时事件一起删。
 */
export const sessionEvents = pgTable(
	"session_events",
	{
		sessionId: uuid("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		seq: integer("seq").notNull(),
		type: text("type").notNull(),
		payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
		createdAt: timestamptz("created_at").notNull(),
		// 助手服务发来的持久事件在助手服务里的位置（纪元加纪元内的序号，#545）：重连时重复收到的事件不存两次
		// （`session_events_assistant_source` 唯一），控制面重启后用最后一条的位置接着收。控制面自己写的事件没有这两列。
		assistantEpoch: text("assistant_epoch"),
		assistantSeq: bigint("assistant_seq", { mode: "number" }),
	},
	(t) => [
		primaryKey({ columns: [t.sessionId, t.seq] }),
		check("session_events_seq", sql`${t.seq} >= 1`),
		check(
			"session_events_assistant_source",
			sql`(${t.assistantEpoch} is null) = (${t.assistantSeq} is null)`,
		),
		// 纪元和序号是整个助手服务共用的，不分会话：同一个位置的事件只存一条。只覆盖有位置的行（控制面自己写的事件两列都空，
		// 不占索引）；`hello` 时按纪元查最大序号（`lastSeqOfEpoch`）也走它。
		uniqueIndex("session_events_assistant_source_idx")
			.on(t.assistantEpoch, t.assistantSeq)
			.where(sql`${t.assistantEpoch} is not null`),
		// 控制面（重）启动时找最后收到的那条助手事件：纪元是随机串、没有先后，按事件产生的时间（助手服务盖的）往回找。
		index("session_events_assistant_latest")
			.on(t.createdAt.desc(), t.assistantSeq.desc())
			.where(sql`${t.assistantEpoch} is not null`),
		// 「上一轮的结局」（会话视图和列表里的 last_turn_outcome）取每个会话最近一条 turn_end：只给 turn_end 建索引
		// （每轮一条），按序号倒序，查询不用扫整个会话的事件（几万条）。谓词写成字面量，查询里也要写成字面量才用得上它。
		index("session_events_turn_end")
			.on(t.sessionId, t.seq.desc())
			.where(sql`${t.type} = 'turn_end'`),
	],
);
