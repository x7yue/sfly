// 场景、运行预设和场景版本（db/schema.ts 汇总所有表）。
import type { FocusItemInput, RunNotificationTrigger } from "@sfly/schema";
import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { orchestrationDocument, timestamptz } from "./columns.js";
import { projects, users } from "./identity-schema.js";
import { sessions } from "./session-schema.js";

/**
 * 关注项最后一次修改的记录（`orchestrations.focus_edit`）：谁、什么时候（控制面时间，ISO 8601）、一句话说明，
 * 以及修改之前的列表：下一次写入恰好把它写回去时，说明记为「撤销」。刚刚撤销过的修改没有可以再撤销的列表。
 */
export interface StoredFocusEdit {
	by: string;
	/** 修改人的用户 ID（ADR 0029）；升级之前记下的、以及没有登录身份的修改为空（旧记录没有这个键）。 */
	by_user_id?: string | null;
	at: string;
	summary: string;
	before: FocusItemInput[] | null;
}

/**
 * 场景：记录当前最新版本号（0 表示还没有保存过版本）。名称和说明不属于版本内容，可以随时修改（#33）。
 * 归档（#33）：archived_at 不为空时不出现在默认列表、不能触发；不物理删除。
 */
export const orchestrations = pgTable(
	"orchestrations",
	{
		id: uuid("id").primaryKey(),
		/**
		 * 所属项目（ADR 0029）；名字没有唯一约束，也不加。场景不能换项目：有运行的场景改 `project_id` 会被
		 * `runs` 上的组合外键（`runs_orchestration_project_fk`，NO ACTION）拒绝。ADR 里没有「把场景搬到别的项目」
		 * 的功能；以后要做时另行设计（在同一个事务里显式地改场景和运行，并处理任务凭据、项目密钥这些带着自己
		 * `project_id` 的相关行）。
		 */
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		name: text("name").notNull(),
		description: text("description").notNull().default(""),
		headVersion: integer("head_version").notNull().default(0),
		createdAt: timestamptz("created_at").notNull(),
		archivedAt: timestamptz("archived_at"),
		/**
		 * 运行通知设置（GLOSSARY「运行通知」，ADR 0020）：和名称、说明一样不属于版本，运行结束时读取当前值。
		 * bot 为空即关闭；bot 不是外键，机器人被删除后设置原样保留（运行结束时记为「未发送」）。
		 */
		runNotifyBot: text("run_notify_bot"),
		runNotifyTrigger: text("run_notify_trigger")
			.$type<RunNotificationTrigger>()
			.notNull()
			.default("failed"),
		/** 卡片标题；空字符串时用场景名。 */
		runNotifyTitle: text("run_notify_title").notNull().default(""),
		/** 附加说明（Markdown）；空字符串即没有。 */
		runNotifyNote: text("run_notify_note").notNull().default(""),
		/**
		 * 关注项（GLOSSARY「关注项」）：场景挑出来、运行中重点展示的图表，按作者设定的顺序，最多 FOCUS_ITEMS_MAX 项
		 * （包括已经失效的）。和运行通知一样不属于版本，改了立即生效。节点 ID 跨版本稳定，图表按标题引用；
		 * 节点在最新版本里的状态每次读的时候对照得出，不存。
		 */
		focusItems: jsonb("focus_items").$type<FocusItemInput[]>().notNull().default([]),
		/** 关注项最后一次修改；从没改过时为空。 */
		focusEdit: jsonb("focus_edit").$type<StoredFocusEdit>(),
		/**
		 * 建这个场景的会话（#495）：会话令牌新建或复制出来的场景记下它，依据是请求带的会话令牌。会话能改、能归档自己建的场景
		 * （不用勾选），场景列表按它筛选（技能找「这个会话的联调副本」）。不是会话建的为空；会话删除时置空。
		 */
		sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
	},
	(t) => [
		// 给 `runs` 的组合外键（运行的项目恒等于它的场景的项目）当目标；`id` 已经是主键，这条约束只为了让外键有可引用的唯一组合。
		unique("orchestrations_id_project").on(t.id, t.projectId),
		// 按会话找它建的场景（场景列表的 `session_id` 筛选），删会话时数据库也按它找要置空的行。
		index("orchestrations_session").on(t.sessionId).where(sql`${t.sessionId} is not null`),
		// 运行通知的触发条件只有这两个值（#446 去掉了 always）：库里不能有认不出的值，运行结束时就不会读到它。
		check(
			"orchestrations_run_notify_trigger",
			sql`${t.runNotifyTrigger} in ('failed', 'failed_or_cancelled')`,
		),
	],
);

/**
 * 运行预设（GLOSSARY「运行预设」，ADR 0024）：场景的设置，不属于版本。values 是「参数名 → 值」，
 * 键就是预设参数的名单；名称在同一个场景内唯一（区分大小写）。场景不物理删除，不需要级联。
 */
export const runPresets = pgTable(
	"run_presets",
	{
		id: uuid("id").primaryKey(),
		orchestrationId: uuid("orchestration_id")
			.notNull()
			.references(() => orchestrations.id),
		name: text("name").notNull(),
		description: text("description").notNull().default(""),
		values: jsonb("values").$type<Record<string, unknown>>().notNull(),
		/** 引用项目密钥的参数 → 密钥名（ADR 0034）；null 是升级前还没搬的行（`secrets/preset-secret-move.ts`），读它用 `presetRefs`。 */
		secretRefs: jsonb("secret_refs").$type<Record<string, string>>().default({}),
		/** 升级前值存下时是 secret 的参数名（ADR 0033）：只给启动时的搬迁用，搬完清空，下一次升级删掉。 */
		secretParams: text("secret_params").array().notNull().default([]),
		createdAt: timestamptz("created_at").notNull(),
		updatedAt: timestamptz("updated_at").notNull(),
		/** 最后修改人的昵称。 */
		updatedBy: text("updated_by").notNull(),
		/** 最后修改人的用户 ID（ADR 0029）；升级之前的记录为空，昵称列照旧保留。 */
		updatedByUserId: uuid("updated_by_user_id").references(() => users.id),
	},
	(t) => [unique("run_presets_name").on(t.orchestrationId, t.name)],
);

/** 编排版本：不可变，同一编排内编号唯一、递增。 */
export const orchestrationVersions = pgTable(
	"orchestration_versions",
	{
		id: uuid("id").primaryKey(),
		orchestrationId: uuid("orchestration_id")
			.notNull()
			.references(() => orchestrations.id),
		number: integer("number").notNull(),
		document: orchestrationDocument("document").notNull(),
		author: text("author").notNull(),
		/** 保存人的用户 ID（ADR 0029）；升级之前的版本为空，昵称列照旧保留。 */
		authorUserId: uuid("author_user_id").references(() => users.id),
		/** 经哪个 AI 编程助手保存（请求头 x-sfly-client 里的 agent/<名称>）；只是标注，浏览器里保存的为空。 */
		authorVia: text("author_via"),
		/** 经哪个令牌保存（令牌的名称，ADR 0029「经 …」）；用登录 Cookie 保存的为空。是可信的，和上面不经校验的标注分开记。 */
		authorToken: text("author_token"),
		/**
		 * 经哪个会话保存（ADR 0027、0029「经 …」）：依据是请求带的会话令牌，不是模型在对话里怎么说，
		 * 也不是可以伪造的 `x-sfly-client` 标注。不是会话保存的为空。
		 */
		sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
		createdAt: timestamptz("created_at").notNull(),
	},
	(t) => [
		unique("orchestration_versions_number").on(t.orchestrationId, t.number),
		// 删会话时数据库按它找引用它的版本（置空）：没有索引就要顺序扫整张表。
		index("orchestration_versions_session").on(t.sessionId).where(sql`${t.sessionId} is not null`),
	],
);
