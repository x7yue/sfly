// 飞书机器人的 Webhook 地址和签名密钥加密存放（#503，ADR 0029「密钥」）：地址相当于一个凭据，拿到它的人就能往群里发消息（ADR 0020）；
// 开启「签名校验」的机器人另外登记一个签名密钥（#478），它也是一份凭据。
// 和项目密钥用同一把钥匙、同一种加密（`secrets/seal.ts`），附加数据是机器人的完整身份「项目 + 名字」：密文挪到别的机器人上解不开，
// 包括别的项目里同名的机器人（#922 之后名字只在项目内唯一），通知不会发到别的项目的群里。签名密钥的附加数据在末尾多一层
// `:signature`，和地址的密文互换也解不开。
// 升级前存的明文地址在启动时搬成密文（`control-plane.ts`），开始服务之前做完；控制面只在发请求、算打码形式时解开。
import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { feishuBots } from "../db/schema.js";
import { open, seal } from "../secrets/seal.js";

/** 附加数据：机器人的完整身份。导出给单元测试核对里面带着项目。 */
export const webhookAad = (project: string, name: string) => `feishu_bots:${project}:${name}`;

/** 加密项目 `project` 里机器人 `name` 的 Webhook 地址，存进 `webhook_sealed`。 */
export function sealWebhookUrl(key: Buffer, project: string, name: string, url: string): Buffer {
	return seal(key, webhookAad(project, name), Buffer.from(url, "utf8"));
}

/** 签名密钥的附加数据：在机器人身份末尾多一层，和 Webhook 地址的密文互不通用。 */
const signatureAad = (project: string, name: string) =>
	`${webhookAad(project, name)}:signature`;

/** 加密项目 `project` 里机器人 `name` 的签名密钥，存进 `signature_sealed`。 */
export function sealSignatureSecret(
	key: Buffer,
	project: string,
	name: string,
	secret: string,
): Buffer {
	return seal(key, signatureAad(project, name), Buffer.from(secret, "utf8"));
}

/** 不能读的机器人行：Webhook 地址还是升级前的明文（启动时的搬迁没做完）。 */
class WebhookNotSealed extends Error {
	override readonly name = "WebhookNotSealed";
}

/**
 * 解开一行里的 Webhook 地址。还是明文的行（没有密文）抛 {@link WebhookNotSealed}：启动时搬完才开始服务，读到它说明搬迁没做完，
 * 不当作地址用。解不开时抛 `SealError`（钥匙不对，或者密文被改过、挪过）。
 */
export function openWebhookUrl(
	key: Buffer,
	row: { projectId: string; name: string; webhookSealed: Buffer | null },
): string {
	if (row.webhookSealed === null) {
		throw new WebhookNotSealed(
			`飞书机器人 ${row.name} 的 Webhook 地址还没有加密：启动时的搬迁没有做完，重启控制面会接着做`,
		);
	}
	return open(
		key,
		webhookAad(row.projectId, row.name),
		row.webhookSealed,
		`飞书机器人 ${row.name} 的 Webhook 地址`,
	).toString("utf8");
}

/**
 * 解开一行里的签名密钥（#478）。没有设置过（没有密文）时返回 null：这个机器人没有开签名校验。
 * 解不开时抛 `SealError`（钥匙不对，或者密文被改过、挪过）。
 */
export function openSignatureSecret(
	key: Buffer,
	row: { projectId: string; name: string; signatureSealed: Buffer | null },
): string | null {
	if (row.signatureSealed === null) return null;
	return open(
		key,
		signatureAad(row.projectId, row.name),
		row.signatureSealed,
		`飞书机器人 ${row.name} 的签名密钥`,
	).toString("utf8");
}

/**
 * 把还是明文的 Webhook 地址搬成密文：每个机器人一条语句（同一条语句写密文、置空明文，条件是这一行还是明文），返回搬了几个。
 * 做到一半退出，下次启动接着做，搬过的不再动；出错直接抛出，启动失败。
 */
export async function sealWebhookUrls(db: Db, key: Buffer): Promise<number> {
	const pending = await db
		.select({ project: feishuBots.projectId, name: feishuBots.name, url: feishuBots.webhookUrl })
		.from(feishuBots)
		.where(isNotNull(feishuBots.webhookUrl));
	let moved = 0;
	for (const { project, name, url } of pending) {
		if (url === null) continue;
		const done = await db
			.update(feishuBots)
			.set({ webhookSealed: sealWebhookUrl(key, project, name, url), webhookUrl: null })
			.where(
				and(
					eq(feishuBots.projectId, project),
					eq(feishuBots.name, name),
					eq(feishuBots.webhookUrl, url),
				),
			)
			.returning({ name: feishuBots.name });
		moved += done.length;
	}
	return moved;
}
