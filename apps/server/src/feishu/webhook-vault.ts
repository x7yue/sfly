// 飞书机器人的 Webhook 地址加密存放（#503，ADR 0029「密钥」）：地址相当于一个凭据，拿到它的人就能往群里发消息（ADR 0020）。
// 和项目密钥用同一把钥匙、同一种加密（`secrets/seal.ts`），附加数据是机器人的名字（主键）：密文挪到别的机器人上解不开。
// 升级前存的明文在启动时搬成密文（`control-plane.ts`），开始服务之前做完；控制面只在发请求、算打码形式时解开。
import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { feishuBots } from "../db/schema.js";
import { open, seal } from "../secrets/seal.js";

const aad = (name: string) => `feishu_bots:${name}`;

/** 加密一个机器人的 Webhook 地址，存进 `webhook_sealed`。 */
export function sealWebhookUrl(key: Buffer, name: string, url: string): Buffer {
	return seal(key, aad(name), Buffer.from(url, "utf8"));
}

/** 不能读的机器人行：Webhook 地址还是升级前的明文（启动时的搬迁没做完）。 */
export class WebhookNotSealed extends Error {
	override readonly name = "WebhookNotSealed";
}

/**
 * 解开一行里的 Webhook 地址。还是明文的行（没有密文）抛 {@link WebhookNotSealed}：启动时搬完才开始服务，读到它说明搬迁没做完，
 * 不当作地址用。解不开时抛 `SealError`（钥匙不对，或者密文被改过、挪过）。
 */
export function openWebhookUrl(
	key: Buffer,
	row: { name: string; webhookSealed: Buffer | null },
): string {
	if (row.webhookSealed === null) {
		throw new WebhookNotSealed(
			`飞书机器人 ${row.name} 的 Webhook 地址还没有加密：启动时的搬迁没有做完，重启控制面会接着做`,
		);
	}
	return open(
		key,
		aad(row.name),
		row.webhookSealed,
		`飞书机器人 ${row.name} 的 Webhook 地址`,
	).toString("utf8");
}

/**
 * 把还是明文的 Webhook 地址搬成密文：每个机器人一条语句（同一条语句写密文、置空明文，条件是这一行还是明文），返回搬了几个。
 * 做到一半退出，下次启动接着做，搬过的不再动；出错直接抛出，启动失败。
 */
export async function sealWebhookUrls(db: Db, key: Buffer): Promise<number> {
	const pending = await db
		.select({ name: feishuBots.name, url: feishuBots.webhookUrl })
		.from(feishuBots)
		.where(isNotNull(feishuBots.webhookUrl));
	let moved = 0;
	for (const { name, url } of pending) {
		if (url === null) continue;
		const done = await db
			.update(feishuBots)
			.set({ webhookSealed: sealWebhookUrl(key, name, url), webhookUrl: null })
			.where(and(eq(feishuBots.name, name), eq(feishuBots.webhookUrl, url)))
			.returning({ name: feishuBots.name });
		moved += done.length;
	}
	return moved;
}
