// 飞书机器人的 Webhook 地址加密存放（#503）：库里只有密文，接口只给打码的形式，发请求用的是解开的地址；升级前存的明文
// 启动时搬成密文，做到一半退出下次接着做，出错让启动失败；只有加密的地址时换掉钥匙也拒绝启动；密文挪到别的机器人上解不开。
// 地址都是明显的假值。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import {
	openWebhookUrl,
	sealWebhookUrl,
	sealWebhookUrls,
	webhookAad,
} from "../src/feishu/webhook-vault.js";
import { VAULT_KEY_FILE } from "../src/secrets/vault-key.js";
import { ApiClient } from "./support/api-client.js";
import { TestAccounts } from "./support/credentials.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("飞书机器人的 Webhook 地址加密存放", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let feishu: FakeFeishu;
	let sql: pg.Client;
	const query = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) =>
		(await sql.query(text, args)).rows as T[];
	/** feishu_bots 整张表（含密文的原始字节）的文字。 */
	const tableText = async () =>
		(
			await query<{ t: string }>(
				"select t::text || encode(coalesce(webhook_sealed, ''), 'escape') as t from feishu_bots t",
			)
		)
			.map((row) => row.t)
			.join("\n");
	const key = async () => readFile(join(cp.dataDir, VAULT_KEY_FILE));
	/** 升级前存下的机器人：只有明文（新代码不会这样写，直接改库）。 */
	const legacyBot = (name: string, url: string) =>
		query(
			"insert into feishu_bots (name, project_id, webhook_url, created_at) values ($1, 'default', $2, now())",
			[name, url],
		);
	const sendTest = async (name: string) => {
		const res = await api.postEmpty(`/projects/default/feishu-bots/${name}/test`);
		expect(res.status, await res.clone().text()).toBe(200);
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		feishu = await startFakeFeishu();
		sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
	});
	afterEach(async () => {
		await sql.end();
		await feishu.close();
		await cp.close();
	});

	it("新建、换地址：库里只有密文，接口只给打码的形式，测试消息发到解开的地址", async () => {
		const first = feishu.webhookUrl("fake-hook-first-5e1a");
		const second = feishu.webhookUrl("fake-hook-second-9c3b");
		const created = await api.createFeishuBot("ops", first);
		expect(JSON.stringify(created)).not.toContain(first);
		expect(await tableText()).not.toContain("fake-hook-first-5e1a");
		expect(await query("select webhook_url from feishu_bots")).toEqual([{ webhook_url: null }]);
		await sendTest("ops");
		expect(feishu.requests.at(-1)?.path).toContain("fake-hook-first-5e1a");

		const replaced = await api.patch("/projects/default/feishu-bots/ops", { webhook_url: second });
		const text = await replaced.text();
		expect(replaced.status, text).toBe(200);
		expect(text).not.toContain("fake-hook-second-9c3b");
		expect(await tableText()).not.toContain("fake-hook-second-9c3b");
		const body = await (await api.get("/projects/default/feishu-bots")).text();
		expect(body).toContain("…");
		expect(body).not.toContain("fake-hook-second-9c3b");
		await sendTest("ops");
		expect(feishu.requests.at(-1)?.path).toContain("fake-hook-second-9c3b");
	});

	it("升级前存的明文：启动时搬成密文、置空明文，地址不变；再启动不再搬", async () => {
		await legacyBot("old-a", feishu.webhookUrl("fake-hook-old-a-77d0"));
		await legacyBot("old-b", feishu.webhookUrl("fake-hook-old-b-2f64"));
		await cp.restart();
		expect(await query("select name, webhook_url from feishu_bots order by name")).toEqual([
			{ name: "old-a", webhook_url: null },
			{ name: "old-b", webhook_url: null },
		]);
		const after = await tableText();
		expect(after).not.toContain("fake-hook-old-a-77d0");
		expect(after).not.toContain("fake-hook-old-b-2f64");
		await sendTest("old-b");
		expect(feishu.requests.at(-1)?.path).toContain("fake-hook-old-b-2f64");
		const sealed = await query("select name, webhook_sealed from feishu_bots order by name");
		await cp.restart();
		expect(await query("select name, webhook_sealed from feishu_bots order by name")).toEqual(
			sealed,
		);
	});

	it("搬到一半出错：启动失败，已搬的留着；去掉出错的原因后再启动，只搬剩下的", async () => {
		await legacyBot("old-a", feishu.webhookUrl("fake-hook-old-a-77d0"));
		await legacyBot("old-b", feishu.webhookUrl("fake-hook-old-b-2f64"));
		// 搬 old-b 时写库失败。
		await query(`create function refuse_old_b() returns trigger language plpgsql as $$
			begin if new.name = 'old-b' then raise exception '模拟写库失败'; end if; return new; end $$`);
		await query(
			"create trigger refuse_old_b before update on feishu_bots for each row execute function refuse_old_b()",
		);
		await expect(cp.restart()).rejects.toThrow();
		expect(
			await query("select name, webhook_url is null as sealed from feishu_bots order by name"),
		).toEqual([
			{ name: "old-a", sealed: true },
			{ name: "old-b", sealed: false },
		]);
		await query("drop trigger refuse_old_b on feishu_bots");
		const database = openDatabase(cp.database.url, () => {});
		try {
			expect(await sealWebhookUrls(database.db, await key())).toBe(1);
			expect(await sealWebhookUrls(database.db, await key())).toBe(0);
		} finally {
			await database.close();
		}
		expect(await tableText()).not.toContain("fake-hook-old");
	});

	it("附加数据是「项目 + 名字」：同一份密文，同名的机器人换一个项目就解不开；别的钥匙、别的名字也解不开；还没搬的明文行不当作地址用", async () => {
		const k = await key();
		expect(webhookAad("alpha", "ops")).toBe("feishu_bots:alpha:ops");
		const sealed = sealWebhookUrl(
			k,
			"default",
			"ops",
			"https://example.invalid/fake-hook-aad-0b7e",
		);
		expect(openWebhookUrl(k, { projectId: "default", name: "ops", webhookSealed: sealed })).toBe(
			"https://example.invalid/fake-hook-aad-0b7e",
		);
		expect(() =>
			openWebhookUrl(k, { projectId: "alpha", name: "ops", webhookSealed: sealed }),
		).toThrow(/飞书机器人 ops 的 Webhook 地址解不开/);
		expect(() =>
			openWebhookUrl(Buffer.alloc(32), {
				projectId: "default",
				name: "ops",
				webhookSealed: sealed,
			}),
		).toThrow(/解不开/);
		expect(() =>
			openWebhookUrl(k, { projectId: "default", name: "dev", webhookSealed: sealed }),
		).toThrow(/飞书机器人 dev 的 Webhook 地址解不开/);
		expect(() =>
			openWebhookUrl(k, { projectId: "default", name: "legacy", webhookSealed: null }),
		).toThrow(/飞书机器人 legacy 的 Webhook 地址还没有加密/);
	});

	it("两个项目各有一个同名的机器人：项目甲的密文挪到项目乙那一行上，列表和测试消息都报错，不发出请求；项目甲的照常", async () => {
		const accounts = new TestAccounts(cp.database.url);
		try {
			await accounts.project("alpha");
		} finally {
			await accounts.close();
		}
		await api.createFeishuBot("ops", feishu.webhookUrl("fake-hook-default-41aa"));
		const created = await api.post("/projects/alpha/feishu-bots", {
			name: "ops",
			webhook_url: feishu.webhookUrl("fake-hook-alpha-6b0e"),
		});
		expect(created.status, await created.clone().text()).toBe(201);
		await query(
			`update feishu_bots set webhook_sealed = (
				select webhook_sealed from feishu_bots where name = 'ops' and project_id = 'default')
			where name = 'ops' and project_id = 'alpha'`,
		);
		const sent = feishu.requests.length;
		const test = await api.postEmpty("/projects/alpha/feishu-bots/ops/test");
		expect(test.status).toBe(500);
		expect((await api.get("/projects/alpha/feishu-bots")).status).toBe(500);
		expect(feishu.requests.length).toBe(sent);
		await sendTest("ops");
		expect(feishu.requests.at(-1)?.path).toContain("fake-hook-default-41aa");
	});
});
