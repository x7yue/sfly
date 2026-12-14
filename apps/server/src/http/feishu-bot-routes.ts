import { feishuBotsApi } from "@sfly/schema";
import type { FastifyInstance, FastifyReply } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { scenariosReferencingBot } from "../feishu/bot-references.js";
import {
	type FeishuBots,
	testMessage,
	toFeishuBotView,
	toTestResult,
} from "../feishu/feishu-bots.js";
import type { FeishuClient } from "../feishu/feishu-client.js";
import type { FeishuDelivery } from "../feishu/feishu-delivery.js";
import { signedBody } from "../feishu/signature.js";
import { pathProject } from "../projects/project-id.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

const notFound = (reply: FastifyReply, name: string) =>
	sendError(reply, 404, "not_found", `飞书机器人「${name}」不存在`);

/**
 * 飞书机器人 API（契约见 @sfly/schema 的 feishuBotsApi，ADR 0020）：登记、列表、修改 Webhook 地址或签名密钥、
 * 删除之前列出引用它的场景、删除（它还没投递的消息被丢弃），以及直接同步发一条测试消息。
 * 接口返回的 Webhook 地址一律是打码后的，签名密钥只返回有没有设置过；每个机器人带着最近一次投递和积压的条数。
 * 项目从路径里取（`/projects/:project/feishu-bots`，#488）；引用列表只列这个项目里的场景。
 */
export function registerFeishuBotRoutes(
	app: FastifyInstance,
	{
		bots,
		client,
		db,
		clock,
		delivery,
	}: {
		bots: FeishuBots;
		client: FeishuClient;
		db: Db;
		clock: Clock;
		/** 删除和换地址之前先让它停下来（#1170）：接口返回时这个机器人的在途请求已经有结果。 */
		delivery: Pick<FeishuDelivery, "pause">;
	},
): void {
	contractRoute(app, feishuBotsApi.list, async ({ params }) => {
		const [list, backlogs] = await Promise.all([
			bots.list(pathProject(params)),
			bots.backlogs(pathProject(params)),
		]);
		return { bots: list.map((bot) => toFeishuBotView(bot, backlogs.get(bot.name) ?? 0)) };
	});

	contractRoute(app, feishuBotsApi.create, async ({ params, body }, reply, raw) => {
		const result = await bots.create(
			pathProject(params),
			body.name,
			body.webhook_url,
			body.signature_secret ?? null,
		);
		if (result.kind === "name_taken") {
			return sendError(
				reply,
				409,
				"name_taken",
				`这个项目里已有飞书机器人「${body.name}」，名称不能重复`,
			);
		}
		const { bot } = result;
		await noteAdminDone(raw.access, () => ({ kind: "feishu_bot_created", name: bot.name }));
		return reply
			.code(201)
			.send(toFeishuBotView(bot, await bots.backlog(pathProject(params), bot.name)));
	});

	contractRoute(app, feishuBotsApi.update, async ({ params, body }, reply, raw) => {
		// 先停下来改（#1170）：接口返回时这个机器人没有还在用旧地址的请求，恢复之后接的地址和签名密钥都是新的一份
		// （地址和密钥本来就取自同一行，投递时一次读到）。
		const resume = await delivery.pause(pathProject(params), params.name);
		let bot: Awaited<ReturnType<FeishuBots["update"]>>;
		try {
			bot = await bots.update(pathProject(params), params.name, {
				webhookUrl: body.webhook_url,
				signatureSecret: body.signature_secret,
			});
		} finally {
			resume();
		}
		if (!bot) return notFound(reply, params.name);
		if (body.webhook_url !== undefined) {
			await noteAdminDone(raw.access, () => ({
				kind: "feishu_bot_webhook_replaced",
				name: params.name,
			}));
		}
		return toFeishuBotView(bot, await bots.backlog(pathProject(params), params.name));
	});

	contractRoute(app, feishuBotsApi.references, async ({ params }, reply) => {
		if (!(await bots.get(pathProject(params), params.name))) return notFound(reply, params.name);
		return { scenarios: await scenariosReferencingBot(db, pathProject(params), params.name) };
	});

	contractRoute(app, feishuBotsApi.remove, async ({ params }, reply, raw) => {
		// 先停下来再删（#1170）：删除事务丢掉的全是真正没发出去的消息；删除返回时没有请求会再发往这个地址。
		// 删除那一刻已经发出去的那一条收不回来，它的结果在删除之前就按实际记下了（送达不会被改成丢弃）。
		const resume = await delivery.pause(pathProject(params), params.name);
		let removed = false;
		try {
			removed = await bots.remove(pathProject(params), params.name);
		} finally {
			resume();
		}
		if (!removed) return notFound(reply, params.name);
		await noteAdminDone(raw.access, () => ({ kind: "feishu_bot_removed", name: params.name }));
		return reply.code(204).send();
	});

	contractRoute(app, feishuBotsApi.test, async ({ params }, reply, raw) => {
		const bot = await bots.get(pathProject(params), params.name);
		if (!bot) return notFound(reply, params.name);
		// 测试消息和队列里的消息走同一处签名（#478）：登记了签名密钥就现算时间戳和签名。
		const body = testMessage(bot.name);
		const result = toTestResult(
			await client.send(
				bot.webhookUrl,
				bot.signatureSecret === null ? body : signedBody(body, bot.signatureSecret, clock.now()),
				{ signed: bot.signatureSecret !== null },
			),
		);
		await noteAdminDone(raw.access, () => ({
			kind: "feishu_bot_tested",
			name: bot.name,
			ok: result.ok,
		}));
		return result;
	});
}
