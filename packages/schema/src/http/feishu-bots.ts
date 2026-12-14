import { z } from "zod";
import { dotSegmentMessage, isDotSegment, nameProblem, nameRefinement } from "../text-safety.js";
import { endpoint, ProjectParams, Timestamp } from "./contract.js";

/**
 * 飞书机器人（GLOSSARY、ADR 0020）相关接口的契约（约定见 ./contract.ts）。
 *
 * 每个机器人属于一个项目，有名称和 Webhook 地址：名称在项目内唯一（两个项目可以各有一个同名的，#502）、创建后不能修改；Webhook 地址相当于一个凭据，
 * 只存在控制面的数据库里，接口返回的一律是打码后的形式（只露出开头和结尾），修改时只能整个替换。
 * 开启了「签名校验」的机器人另外登记一个签名密钥（#478）：接口只写不读，响应里只有有没有设置过（`signature`），修改时不填就沿用原值。
 */

/** 机器人名称的长度上限（字符数）。 */
export const FEISHU_BOT_NAME_MAX = 64;
/** Webhook 地址的长度上限（字符数）。 */
export const WEBHOOK_URL_MAX = 2048;
/** 签名密钥的长度上限（字符数）：飞书生成的是 32 位的字母和数字，留足余量。 */
export const SIGNATURE_SECRET_MAX = 256;

const HttpUrl = z.url({ protocol: /^https?$/ });

/** 是不是 http 或 https 地址（带主机）。 */
export const isHttpUrl = (value: string): boolean => HttpUrl.safeParse(value).success;

/** 机器人名称：去掉首尾空白后 1 到 {@link FEISHU_BOT_NAME_MAX} 个字符，不能是 `.`、`..`（#791）。 */
export const FeishuBotName = z
	.string()
	.trim()
	.min(1, "名称不能为空")
	.max(FEISHU_BOT_NAME_MAX, `名称不能超过 ${FEISHU_BOT_NAME_MAX} 个字符`)
	.refine((name) => !isDotSegment(name), dotSegmentMessage("名称"));

/**
 * 新登记的机器人名称：{@link FeishuBotName} 之外还要过名字的那张表（#714，和令牌的名称同一个判断）。只在登记时查：名称创建后不能改，
 * 选运行通知的机器人等别处引用名字时用 {@link FeishuBotName}，升级前起的旧名字照样能选。
 */
export const NewFeishuBotName = FeishuBotName.refine(
	(name) => nameProblem(name) === undefined,
	nameRefinement("机器人的名称"),
);

/** Webhook 地址：必须是 http 或 https 地址，不含空白字符。 */
export const FeishuWebhookUrl = z
	.string()
	.trim()
	.min(1, "Webhook 地址不能为空")
	.max(WEBHOOK_URL_MAX, `Webhook 地址不能超过 ${WEBHOOK_URL_MAX} 个字符`)
	.refine((value) => !/\s/.test(value), "Webhook 地址不能含空白字符")
	.refine(isHttpUrl, "Webhook 地址必须是 http 或 https 地址");

/**
 * 签名密钥（#478）：非空、不含空白字符。飞书机器人设置里开启「签名校验」时给出的那串字符，被当作凭据对待：
 * 只写不读，接口里只有有没有设置过。
 */
export const FeishuSignatureSecret = z
	.string()
	.trim()
	.min(1, "签名密钥不能为空")
	.max(SIGNATURE_SECRET_MAX, `签名密钥不能超过 ${SIGNATURE_SECRET_MAX} 个字符`)
	.refine((value) => !/\s/.test(value), "签名密钥不能含空白字符");

/**
 * 一个机器人最近一次投递（ADR 0020）：控制面每向飞书发一次请求记一次（重试也算，丢弃不算），所以一条消息正在重试时，
 * 这里已经是失败。
 */
export const FeishuLastDelivery = z.object({
	/** 这次请求得到结果的时间（控制面时间）。 */
	at: Timestamp,
	/** 送达了吗。 */
	ok: z.boolean(),
	/** 没送达时的中文原因和下一步（Webhook 地址已打码）；送达时为 null。 */
	message: z.string().nullable(),
});

export const FeishuBotView = z.object({
	name: z.string(),
	/** 打码后的 Webhook 地址：只露出开头和结尾。完整地址不通过任何接口返回。 */
	webhook_url: z.string(),
	/** 有没有登记签名密钥（飞书群的机器人开了「签名校验」时登记的那串字符）。密钥本身不通过任何接口返回。 */
	signature: z.boolean(),
	created_at: Timestamp,
	/** 最近一次投递；还没有投递过时为 null。 */
	last_delivery: FeishuLastDelivery.nullable(),
	/** 积压：还在排队、没有结果的消息条数（包括等着重试的）。 */
	backlog: z.number().int().nonnegative(),
});

/** 「发送测试消息」的结果；失败也是 200，结果在 `ok` 里。 */
export const FeishuTestResult = z.object({
	/** 消息有没有送达。 */
	ok: z.boolean(),
	/** 一句话说明结果：成功是「测试消息已送达」，失败是中文原因（Webhook 地址已打码）。 */
	message: z.string(),
	/** 失败时的下一步（中文）；成功时为 null。 */
	next_step: z.string().nullable(),
	/** 飞书返回的错误码；成功，或者没有收到飞书的响应（网络错误、超时）时为 null。 */
	feishu_code: z.number().int().nullable(),
	/** 收到响应时的 HTTP 状态码；网络错误和超时为 null。 */
	http_status: z.number().int().nullable(),
});

/**
 * 一处引用飞书机器人的地方。`kind` 区分引用的种类：「飞书机器人」类型的输入的常量值（`feishu_bot_input`，指出节点和输入名）、
 * 场景设置里的运行通知（`run_notification`，场景自己的设置，不在某个节点上）。
 */
export const FeishuBotReference = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("feishu_bot_input"), node_id: z.string(), input: z.string() }),
	z.object({ kind: z.literal("run_notification") }),
]);

/** 引用了某个飞书机器人的场景，和场景里引用它的地方。 */
export const FeishuBotScenario = z.object({
	orchestration_id: z.string(),
	name: z.string(),
	references: z.array(FeishuBotReference).min(1),
});

const NameParams = ProjectParams.extend({
	/** 机器人名称（登记时起的，创建后不能改）。 */
	name: z.string().min(1),
});

export const feishuBotsApi = {
	/** 项目里的全部飞书机器人，按名称排序。 */
	list: endpoint({
		method: "GET",
		path: "/projects/:project/feishu-bots",
		summary: "列出项目里的飞书机器人（Webhook 地址已打码）",
		effect: "read",
		resource: { kind: "feishu_bot", target: "collection" },
		client: true,
		key: ["feishu-bots", "list"],
		params: ProjectParams,
		response: z.object({ bots: z.array(FeishuBotView) }),
	}),
	/**
	 * 登记一个飞书机器人（201）。这个项目里已有同名的机器人时 409 `name_taken`（别的项目里有同名的不影响）。
	 */
	create: endpoint({
		method: "POST",
		path: "/projects/:project/feishu-bots",
		summary: "登记一个飞书机器人",
		effect: "write",
		resource: { kind: "feishu_bot", target: "collection" },
		client: true,
		key: ["feishu-bots", "create"],
		params: ProjectParams,
		body: z.object({
			/** 机器人名称：在项目内唯一（别的项目里可以有同名的），创建后不能改。 */
			name: NewFeishuBotName,
			/** 飞书自定义机器人的 Webhook 地址（相当于一个凭据，响应里是打码的）。 */
			webhook_url: FeishuWebhookUrl,
			/**
			 * 机器人开了「签名校验」时登记的签名密钥（相当于一个凭据，响应里只返回有没有设置过）。
			 * 不填就是不开启：发请求时不带时间戳和签名。
			 */
			signature_secret: FeishuSignatureSecret.optional(),
		}),
		response: FeishuBotView,
	}),
	/**
	 * 修改机器人的凭据：替换 Webhook 地址、换成新的签名密钥，至少给一项；没给的沿用原值（只改签名密钥时不用重填看不到的地址）。
	 * 名称创建后不能修改：请求里带 `name` 返回 400 `name_immutable`。机器人不存在 404 `not_found`。
	 */
	update: endpoint({
		method: "PATCH",
		path: "/projects/:project/feishu-bots/:name",
		summary: "修改一个飞书机器人的 Webhook 地址或签名密钥",
		effect: "write",
		resource: { kind: "feishu_bot", target: { params: "name" } },
		client: true,
		key: ["feishu-bots", "update"],
		params: NameParams,
		body: z
			.strictObject({
				/** 新的 Webhook 地址（相当于一个凭据，响应里是打码的）；不填沿用原值。 */
				webhook_url: FeishuWebhookUrl.optional(),
				/** 新的签名密钥（相当于一个凭据，响应里只返回有没有设置过）；不填沿用原值。 */
				signature_secret: FeishuSignatureSecret.optional(),
			})
			.refine((body) => body.webhook_url !== undefined || body.signature_secret !== undefined, {
				message: "要改 Webhook 地址或签名密钥，至少填一项",
			}),
		requestError: ({ body }) =>
			typeof body === "object" && body !== null && "name" in body
				? {
						code: "name_immutable",
						message: "飞书机器人的名称创建后不能修改；要换名称，请新建一个机器人再删除旧的",
					}
				: undefined,
		response: FeishuBotView,
	}),
	/**
	 * 引用这个机器人的场景（删除之前列出，删除不受它影响）：最新场景版本里「飞书机器人」类型的输入的常量值，
	 * 以及场景设置里的运行通知，按场景名排序；已归档的场景不列。
	 * 机器人不存在 404 `not_found`。
	 */
	references: endpoint({
		method: "GET",
		path: "/projects/:project/feishu-bots/:name/references",
		summary: "列出引用一个飞书机器人的场景",
		effect: "read",
		resource: { kind: "feishu_bot", target: { params: "name" } },
		client: true,
		key: ["feishu-bots", "references"],
		params: NameParams,
		response: z.object({
			/** 引用这个机器人的场景（最新版本里的飞书通知节点、「飞书机器人」类型的输入，以及运行通知设置），按场景名排序。 */
			scenarios: z.array(FeishuBotScenario),
		}),
	}),
	/** 删除（204）。机器人不存在 404 `not_found`。 */
	remove: endpoint({
		method: "DELETE",
		path: "/projects/:project/feishu-bots/:name",
		summary: "删除一个飞书机器人",
		effect: "write",
		resource: { kind: "feishu_bot", target: { params: "name" } },
		removes: true,
		client: true,
		key: ["feishu-bots", "remove"],
		params: NameParams,
		response: z.undefined(),
	}),
	/**
	 * 发送测试消息：不经过发送队列，直接同步向 Webhook 地址发一条固定文本（单次超时 10 秒），
	 * 把飞书的结果翻译成中文返回。机器人不存在 404 `not_found`。
	 */
	test: endpoint({
		method: "POST",
		path: "/projects/:project/feishu-bots/:name/test",
		summary: "向一个飞书机器人的群里同步发一条测试消息",
		effect: "write",
		resource: { kind: "feishu_bot", target: { params: "name" } },
		client: true,
		key: ["feishu-bots", "test"],
		params: NameParams,
		response: FeishuTestResult,
	}),
};

export type FeishuLastDelivery = z.infer<typeof FeishuLastDelivery>;
export type FeishuBotView = z.infer<typeof FeishuBotView>;
export type FeishuTestResult = z.infer<typeof FeishuTestResult>;
export type FeishuBotReference = z.infer<typeof FeishuBotReference>;
export type FeishuBotScenario = z.infer<typeof FeishuBotScenario>;
