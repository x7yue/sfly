import { feishuBotsApi } from "@sfly/schema";
import type { FastifyInstance, FastifyReply } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import type { Db } from "../db/database.js";
import { scenariosReferencingBot } from "../feishu/bot-references.js";
import {
	type FeishuBots,
	testMessage,
	toFeishuBotView,
	toTestResult,
} from "../feishu/feishu-bots.js";
import type { FeishuClient } from "../feishu/feishu-client.js";
import { pathProject } from "../projects/project-id.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

const notFound = (reply: FastifyReply, name: string) =>
	sendError(reply, 404, "not_found", `飞书机器人「${name}」不存在`);

/**
 * 飞书机器人 API（契约见 @sfly/schema 的 feishuBotsApi，ADR 0020）：登记、列表、替换 Webhook 地址、
 * 删除之前列出引用它的场景、删除（它还没投递的消息被丢弃），以及直接同步发一条测试消息。
 * 接口返回的 Webhook 地址一律是打码后的；每个机器人带着最近一次投递和积压的条数。
 * 项目从路径里取（`/projects/:project/feishu-bots`，#488）；引用列表只列这个项目里的场景。
 */
export function registerFeishuBotRoutes(
	app: FastifyInstance,
	{ bots, client, db }: { bots: FeishuBots; client: FeishuClient; db: Db },
): void {
	contractRoute(app, feishuBotsApi.list, async ({ params }) => {
		const [list, backlogs] = await Promise.all([
			bots.list(pathProject(params)),
			bots.backlogs(pathProject(params)),
		]);
		return { bots: list.map((bot) => toFeishuBotView(bot, backlogs.get(bot.name) ?? 0)) };
	});

	contractRoute(app, feishuBotsApi.create, async ({ params, body }, reply, raw) => {
		const result = await bots.create(pathProject(params), body.name, body.webhook_url);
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

	contractRoute(app, feishuBotsApi.replaceWebhook, async ({ params, body }, reply, raw) => {
		const bot = await bots.replaceWebhookUrl(pathProject(params), params.name, body.webhook_url);
		if (!bot) return notFound(reply, params.name);
		await noteAdminDone(raw.access, () => ({
			kind: "feishu_bot_webhook_replaced",
			name: params.name,
		}));
		return toFeishuBotView(bot, await bots.backlog(pathProject(params), params.name));
	});

	contractRoute(app, feishuBotsApi.references, async ({ params }, reply) => {
		if (!(await bots.get(pathProject(params), params.name))) return notFound(reply, params.name);
		return { scenarios: await scenariosReferencingBot(db, pathProject(params), params.name) };
	});

	contractRoute(app, feishuBotsApi.remove, async ({ params }, reply, raw) => {
		if (!(await bots.remove(pathProject(params), params.name))) return notFound(reply, params.name);
		await noteAdminDone(raw.access, () => ({ kind: "feishu_bot_removed", name: params.name }));
		return reply.code(204).send();
	});

	contractRoute(app, feishuBotsApi.test, async ({ params }, reply, raw) => {
		const bot = await bots.get(pathProject(params), params.name);
		if (!bot) return notFound(reply, params.name);
		const result = toTestResult(await client.send(bot.webhookUrl, testMessage(bot.name)));
		await noteAdminDone(raw.access, () => ({
			kind: "feishu_bot_tested",
			name: bot.name,
			ok: result.ok,
		}));
		return result;
	});
}
