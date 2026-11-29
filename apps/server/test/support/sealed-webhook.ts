// 测试里直接写库登记飞书机器人：Webhook 地址按控制面的钥匙加密（#503），和控制面自己写的一样。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sealWebhookUrl } from "../../src/feishu/webhook-vault.js";
import { VAULT_KEY_FILE } from "../../src/secrets/vault-key.js";

/** 用数据目录 `dataDir` 里的钥匙加密项目 `project` 里机器人 `name` 的 Webhook 地址，写进 `feishu_bots.webhook_sealed`。 */
export async function sealedWebhook(
	dataDir: string,
	project: string,
	name: string,
	url: string,
): Promise<Buffer> {
	return sealWebhookUrl(await readFile(join(dataDir, VAULT_KEY_FILE)), project, name, url);
}
