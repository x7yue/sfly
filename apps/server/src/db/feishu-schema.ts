// 飞书机器人和飞书消息（db/schema.ts 汇总所有表）。
import { sql } from "drizzle-orm";
import {
	bigserial,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uuid,
} from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { bytea, timestamptz } from "./columns.js";
import { projects } from "./identity-schema.js";
import { runs, tasks } from "./run-schema.js";

/**
 * 飞书机器人（ADR 0020）：按名称唯一，创建后不能改名。Webhook 地址相当于一个凭据，加密存放在 `webhook_sealed`（#503，和项目密钥
 * 同一把钥匙，src/feishu/webhook-vault.ts）；`webhook_url` 是升级前存的明文，启动时搬成密文后置空，两列恰好有一列有值。
 * 接口不返回完整地址，界面和日志里只有打码的形式（src/feishu/webhook-url.ts）。
 * `signature_sealed` 是机器人开启「签名校验」时登记的签名密钥（#478，同样加密存放，附加数据带着 `:signature`）：可空，
 * 为空就是这个机器人没开签名校验；接口只返回有没有设置过，不返回密钥本身。
 * `last_delivery_*` 是最近一次投递（每发一次请求记一次，重试也算，丢弃不算）的控制面时间、是否送达和失败的原因（中文），
 * 管理页显示它；记在机器人上，不随投递记录的保留期清理。
 */
export const feishuBots = pgTable(
	"feishu_bots",
	{
		name: text("name").notNull(),
		/** 所属项目（ADR 0029）；名字项目内唯一（#502）。 */
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		webhookUrl: text("webhook_url"),
		webhookSealed: bytea("webhook_sealed"),
		/** 签名校验的密钥（#478），加密存放；为空时这个机器人没有开签名校验。 */
		signatureSealed: bytea("signature_sealed"),
		createdAt: timestamptz("created_at").notNull(),
		lastDeliveryAt: timestamptz("last_delivery_at"),
		lastDeliveryOk: boolean("last_delivery_ok"),
		lastDeliveryError: text("last_delivery_error"),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.name] }),
		// 明文和密文恰好有一列：搬成密文的同一条语句置空明文，不会两列都有。
		check("feishu_bots_webhook_one", sql`num_nonnulls(${t.webhookUrl}, ${t.webhookSealed}) = 1`),
	],
);

/**
 * 飞书消息的来源：`ctx.notify`、运行通知。历史记录里还有 `node`：已移除的飞书通知节点（ADR 0028）发的消息，
 * 读的地方不分来源，所以不留在类型里。
 */
export type FeishuMessageSource = "notify" | "run_notification";

export type FeishuMessageStatus = "queued" | "delivered" | "failed" | "discarded";

/**
 * 飞书发送队列（ADR 0020）：消息先写进这里，再由控制面投递
 * （src/feishu/feishu-delivery.ts）。同一个机器人的消息按 `seq`（入队顺序）串行投递；投递的结果只记在这里和任务日志里，
 * 从不改变节点、任务、链或运行的状态。`bot_name` 不是外键：机器人删除后，它没有投递的消息记为已丢弃。
 * 可重试的失败之后消息仍然排队：`attempts` 记已经尝试的次数，`next_attempt_at`（控制面时间）是最早的下一次尝试，
 * 重启之后继续按它算。投递记录跟随所属运行的保留期。
 */
export const feishuMessages = pgTable(
	"feishu_messages",
	{
		/** 入队顺序。 */
		seq: bigserial("seq", { mode: "number" }).primaryKey(),
		/** 发给哪个项目的机器人（#502）：发起它的运行所在的项目；投递按「项目 + 名字」找机器人。 */
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		botName: text("bot_name").notNull(),
		source: text("source").$type<FeishuMessageSource>().notNull(),
		/** 发起这条消息的运行和任务（`ctx.notify`、运行通知的运行）；投递结果写进这个任务的日志。 */
		runId: uuid("run_id").references(() => runs.id),
		taskId: uuid("task_id").references(() => tasks.id),
		/** 完整的飞书请求体。 */
		body: jsonb("body").$type<Record<string, unknown>>().notNull(),
		/** 入队时间（控制面时间）。 */
		enqueuedAt: timestamptz("enqueued_at").notNull(),
		status: text("status").$type<FeishuMessageStatus>().notNull().default("queued"),
		attempts: integer("attempts").notNull().default(0),
		/** 可重试的失败之后，最早的下一次尝试（控制面时间）；还没有失败过、或已经有结果时为空。 */
		nextAttemptAt: timestamptz("next_attempt_at"),
		/** 最后一次失败（或丢弃）的原因，中文，Webhook 地址已打码。 */
		lastError: text("last_error"),
		/** 送达、失败或丢弃的时间。 */
		finishedAt: timestamptz("finished_at"),
	},
	(t) => [
		index("feishu_messages_queued")
			.on(t.projectId, t.botName, t.seq)
			.where(sql`${t.status} = 'queued'`),
	],
);
