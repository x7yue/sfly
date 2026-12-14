import type { FeishuBotView, FeishuTestResult } from "@sfly/schema";
import { and, asc, count, eq } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { feishuBots, feishuMessages } from "../db/schema.js";
import type { TaskLogs } from "../logs/task-logs.js";
import type { ProjectId } from "../projects/project-id.js";
import { discardNote, logDiscards } from "./discards.js";
import type { FeishuSendResult } from "./feishu-client.js";
import { maskWebhookUrl } from "./webhook-url.js";
import {
	openSignatureSecret,
	openWebhookUrl,
	sealSignatureSecret,
	sealWebhookUrl,
} from "./webhook-vault.js";

/**
 * 一个飞书机器人（ADR 0020）。`webhookUrl` 是解开的完整地址（相当于凭据，库里加密存放，`webhook-vault.ts`），只在控制面内部
 * 用来发请求；对外一律用 {@link toFeishuBotView} 打码。`signatureSecret` 是解开的签名密钥（#478）：为 null 时这个机器人没有开
 * 签名校验，发请求时不带时间戳和签名；同样只在控制面内部用来算签名，对外只说有没有设置过。
 */
export interface FeishuBot {
	name: string;
	webhookUrl: string;
	/** 签名校验的密钥；没有设置过时为 null。 */
	signatureSecret: string | null;
	createdAt: Date;
	/** 最近一次投递（每发一次请求记一次）；还没有投递过时为 null。 */
	lastDelivery: { at: Date; ok: boolean; message: string | null } | null;
}

export type CreateFeishuBotResult = { kind: "created"; bot: FeishuBot } | { kind: "name_taken" };

/**
 * 接口返回的形式：Webhook 地址打码；`backlog` 是这个机器人还在排队的消息条数。
 * 签名密钥只给出有没有设置过（`signature`），和地址一样不返回原值。
 */
export const toFeishuBotView = (bot: FeishuBot, backlog: number): FeishuBotView => ({
	name: bot.name,
	webhook_url: maskWebhookUrl(bot.webhookUrl),
	signature: bot.signatureSecret !== null,
	created_at: bot.createdAt.toISOString(),
	last_delivery: bot.lastDelivery && {
		at: bot.lastDelivery.at.toISOString(),
		ok: bot.lastDelivery.ok,
		message: bot.lastDelivery.message,
	},
	backlog,
});

/** 固定的测试消息：文本里带「sfly」，机器人用关键词校验时可以把它设为关键词。 */
export const testMessage = (name: string) => ({
	msg_type: "text",
	content: { text: `sfly 测试消息：飞书机器人「${name}」已连通，这条消息由控制面发出。` },
});

/** 测试消息的发送结果，翻译成接口返回的形式。 */
export const toTestResult = (result: FeishuSendResult): FeishuTestResult =>
	result.ok
		? {
				ok: true,
				message: "测试消息已送达",
				next_step: null,
				feishu_code: null,
				http_status: result.httpStatus,
			}
		: {
				ok: false,
				message: result.failure.reason,
				next_step: result.failure.nextStep,
				feishu_code: result.failure.code,
				http_status: result.failure.httpStatus,
			};

type FeishuBotRow = typeof feishuBots.$inferSelect;
const toBot = (key: Buffer, row: FeishuBotRow): FeishuBot => ({
	name: row.name,
	webhookUrl: openWebhookUrl(key, row),
	signatureSecret: openSignatureSecret(key, row),
	createdAt: row.createdAt,
	lastDelivery:
		row.lastDeliveryAt === null || row.lastDeliveryOk === null
			? null
			: { at: row.lastDeliveryAt, ok: row.lastDeliveryOk, message: row.lastDeliveryError },
});

/**
 * 飞书机器人的存取。每个机器人属于一个项目（ADR 0029），名字项目内唯一、不能修改（#502）：列表和按名字取、新建、改、删
 * 都要传项目，别的项目的机器人和不存在一样，两个项目可以各有一个同名的机器人。
 */
export class FeishuBots {
	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			/** 加密 Webhook 地址的钥匙（数据目录里的钥匙文件，`secrets/vault-key.ts`）。 */
			key: Buffer;
			/** 删除机器人时，丢弃的消息的结果写进发起它们的任务的日志。 */
			logs: Pick<TaskLogs, "appendSystem">;
			/** 写日志失败时调用：删除已经完成，不能因此让请求失败。 */
			onError: (error: unknown) => void;
		},
	) {}

	/** 这个项目里登记的机器人，按名称排序。 */
	async list(project: ProjectId): Promise<FeishuBot[]> {
		const rows = await this.deps.db
			.select()
			.from(feishuBots)
			.where(eq(feishuBots.projectId, project))
			.orderBy(asc(feishuBots.name));
		return rows.map((row) => toBot(this.deps.key, row));
	}

	/** 这个项目里按名字取机器人；不存在或属于别的项目时返回 undefined。 */
	async get(project: ProjectId, name: string): Promise<FeishuBot | undefined> {
		const [row] = await this.deps.db
			.select()
			.from(feishuBots)
			.where(and(eq(feishuBots.projectId, project), eq(feishuBots.name, name)));
		return row && toBot(this.deps.key, row);
	}

	/** 这个项目里每个机器人还在排队的消息条数（没有排队消息的机器人不在里面）；消息记着发给哪个项目的机器人（#502）。 */
	async backlogs(project: ProjectId): Promise<Map<string, number>> {
		const rows = await this.deps.db
			.select({ bot: feishuMessages.botName, queued: count() })
			.from(feishuMessages)
			.where(and(eq(feishuMessages.projectId, project), eq(feishuMessages.status, "queued")))
			.groupBy(feishuMessages.botName);
		return new Map(rows.map((row) => [row.bot, row.queued]));
	}

	/** 这个项目里这个机器人还在排队的消息条数（规则见 {@link backlogs}）。 */
	async backlog(project: ProjectId, name: string): Promise<number> {
		return (await this.backlogs(project)).get(name) ?? 0;
	}

	/**
	 * 在这个项目里登记机器人；这个项目里已有同名的机器人时返回 name_taken（别的项目里有同名的不影响，#502）。
	 * `signatureSecret` 为 null 表示不登记签名密钥（机器人没有开签名校验，#478）。
	 */
	async create(
		project: ProjectId,
		name: string,
		webhookUrl: string,
		signatureSecret: string | null,
	): Promise<CreateFeishuBotResult> {
		const [row] = await this.deps.db
			.insert(feishuBots)
			.values({
				name,
				projectId: project,
				webhookSealed: sealWebhookUrl(this.deps.key, project, name, webhookUrl),
				signatureSealed:
					signatureSecret === null
						? null
						: sealSignatureSecret(this.deps.key, project, name, signatureSecret),
				createdAt: this.deps.clock.now(),
			})
			.onConflictDoNothing()
			.returning();
		return row ? { kind: "created", bot: toBot(this.deps.key, row) } : { kind: "name_taken" };
	}

	/**
	 * 修改机器人的凭据（#478）：给了 `webhookUrl` 就整个替换地址（页面看不到原值，只能整个替换），给了 `signatureSecret`
	 * 就换成新的签名密钥；没给的沿用原值（所以只改签名密钥时不用重填地址，也不改变「有没有设置过签名密钥」）。
	 * 机器人不存在或属于别的项目时返回 undefined。
	 */
	async update(
		project: ProjectId,
		name: string,
		change: { webhookUrl?: string; signatureSecret?: string },
	): Promise<FeishuBot | undefined> {
		const [row] = await this.deps.db
			.update(feishuBots)
			.set({
				...(change.webhookUrl === undefined
					? {}
					: {
							webhookSealed: sealWebhookUrl(this.deps.key, project, name, change.webhookUrl),
							webhookUrl: null,
						}),
				...(change.signatureSecret === undefined
					? {}
					: {
							signatureSealed: sealSignatureSecret(
								this.deps.key,
								project,
								name,
								change.signatureSecret,
							),
						}),
			})
			.where(and(eq(feishuBots.projectId, project), eq(feishuBots.name, name)))
			.returning();
		return row && toBot(this.deps.key, row);
	}

	/**
	 * 删除；机器人不存在或属于别的项目时返回 false。它还没有投递的消息在同一个事务里记为「已丢弃：机器人已删除」，
	 * 提交之后把结果写进发起它们的任务的日志。
	 */
	async remove(project: ProjectId, name: string): Promise<boolean> {
		const discarded = await this.deps.db.transaction(async (tx) => {
			const removed = await tx
				.delete(feishuBots)
				.where(and(eq(feishuBots.projectId, project), eq(feishuBots.name, name)))
				.returning({ name: feishuBots.name });
			if (removed.length === 0) return undefined;
			return tx
				.update(feishuMessages)
				.set({
					status: "discarded",
					lastError: discardNote("bot_removed", name),
					nextAttemptAt: null,
					finishedAt: this.deps.clock.now(),
				})
				.where(
					and(
						eq(feishuMessages.projectId, project),
						eq(feishuMessages.botName, name),
						eq(feishuMessages.status, "queued"),
					),
				)
				.returning({ taskId: feishuMessages.taskId });
		});
		if (discarded === undefined) return false;
		await logDiscards(this.deps.logs, discarded, "bot_removed", name).catch(this.deps.onError);
		return true;
	}
}
