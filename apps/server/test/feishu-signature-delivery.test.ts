// 签名校验在投递路径上的行为（#478、ADR 0037）：登记了签名密钥的机器人每次发送都按那次发送时的控制面时间现算
// 时间戳和签名，放在请求体顶层；签名不存进队列，重试时重算。三种格式（文本消息、卡片、原始消息）、投递、重试和
// 测试消息都走同一处；没登记密钥的机器人发出的请求体和改动前逐字节相同。
// HTTP API + 真实 PostgreSQL + 手动时钟 + 假飞书 Webhook 服务（support/fake-feishu.ts）；
// 消息由 support/feishu-source.ts 直接放进真实的发送队列（和 ctx.notify 同一条入队路径）。
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { interactiveCard, textMessage } from "../src/feishu/messages.js";
import { feishuSignature } from "../src/feishu/signature.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { type FakeFeishu, type FeishuRequest, startFakeFeishu } from "./support/fake-feishu.js";
import { type FeishuSource, startFeishuSource } from "./support/feishu-source.js";
import type { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECRET = "sfly-signature-2f7c9a41";
const SECOND = 1000;

interface SignedJson {
	timestamp: string;
	sign: string;
}

describe("签名校验", () => {
	let cp: TestControlPlane;
	let clock: ManualClock;
	let api: ApiClient;
	let feishu: FakeFeishu;
	let source: FeishuSource;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		clock = cp.clock as ManualClock;
		api = new ApiClient(cp);
		source = await startFeishuSource(cp, api);
		feishu = await startFakeFeishu({ clock });
	});
	afterEach(async () => {
		await feishu.close();
		await source.close();
		await cp.close();
	});

	/** 签名时控制面的时间：秒级时间戳就是它除以 1000 取整。 */
	const secondOf = (time: Date) => Math.floor(time.getTime() / SECOND).toString();
	/** 按假飞书收到的原文重算签名：用请求体里的 timestamp 和密钥，和飞书校验的方式一样。 */
	const expectedSign = (timestamp: string) =>
		feishuSignature(SECRET, new Date(Number(timestamp) * SECOND)).sign;
	/** 等第 n 个请求到达。重试要等真实的退避定时器，整套测试并行跑、数据库忙的时候放宽一点。 */
	const request = async (n: number, timeoutMs = 10_000): Promise<FeishuRequest> => {
		await eventually(() => expect(feishu.requests.length).toBeGreaterThanOrEqual(n), timeoutMs);
		return feishu.requests[n - 1] as FeishuRequest;
	};
	/** 队列里这个运行那一条消息的请求体（投递之前存下的原文）。 */
	const queuedBody = async (runId: string): Promise<Record<string, unknown>> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const { rows } = await client.query<{ body: Record<string, unknown> }>(
				"select body from feishu_messages where run_id = $1",
				[runId],
			);
			expect(rows).toHaveLength(1);
			return rows[0]?.body as Record<string, unknown>;
		} finally {
			await client.end();
		}
	};
	/**
	 * 等控制面记下第一次尝试的失败、把下一次重试排上（#1316）：退避是 503 回来、这次尝试有了结果时按那一刻的控制面
	 * 时间算的（`feishu-delivery.ts` 的 `#deliver`）。拨钟赶在它之前，`nextAttemptAt` 会按拨过之后的现在再加一秒，
	 * 第二次尝试就永远等不到。
	 */
	const retryScheduled = async (runId: string): Promise<void> => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			await eventually(async () => {
				const { rows } = await client.query<{ attempts: number; next_attempt_at: Date | null }>(
					"select attempts, next_attempt_at from feishu_messages where run_id = $1",
					[runId],
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.attempts).toBe(1);
				expect(rows[0]?.next_attempt_at).not.toBeNull();
			});
		} finally {
			await client.end();
		}
	};
	const testMessage = (name: string) => api.postEmpty(`/projects/default/feishu-bots/${name}/test`);

	describe("登记了签名密钥的机器人", () => {
		beforeEach(async () => {
			await api.createFeishuBot("ops", feishu.webhookUrl("signed-token"), SECRET);
		});

		it("文本消息：请求体顶层是这次发送时控制面的时间戳和按飞书算法算的签名", async () => {
			const run = await source.run();
			await run.text("hi");
			const sent = await request(1);

			expect(sent.json).toEqual({
				msg_type: "text",
				content: { text: "hi" },
				timestamp: secondOf(sent.at as Date),
				sign: expectedSign(secondOf(sent.at as Date)),
			});
		});

		it("卡片和原始消息也一样：三种格式都带同一对字段", async () => {
			const run = await source.run();
			await run.raw(
				interactiveCard({ title: "运行失败", color: "red" }, [
					{ tag: "markdown", content: "节点「构建」失败" },
				]),
			);
			await run.raw({ msg_type: "post", content: { post: { zh_cn: { title: "", content: [] } } } });

			for (const sent of [await request(1), await request(2)]) {
				const json = sent.json as SignedJson;
				expect(json.timestamp).toBe(secondOf(sent.at as Date));
				expect(json.sign).toBe(expectedSign(json.timestamp));
			}
			// 原来的字段原样保留。
			const card = (await request(1)).json as { msg_type: string; card: { schema: string } };
			expect(card.msg_type).toBe("interactive");
			expect(card.card.schema).toBe("2.0");
		});

		it("重试时按那次发送的时间重算：每次尝试的时间戳都是那次发送时的控制面时间", async () => {
			feishu.reply({ status: 503 });
			const run = await source.run();
			await run.text("retry");
			const first = await request(1);
			await retryScheduled(run.runId);
			// 退避 1 秒：第二次尝试在下一秒。
			clock.advance(SECOND);
			const second = await request(2);

			const firstJson = first.json as SignedJson;
			const secondJson = second.json as SignedJson;
			expect(firstJson.timestamp).toBe(secondOf(first.at as Date));
			expect(secondJson.timestamp).toBe(secondOf(second.at as Date));
			expect(Number(secondJson.timestamp)).toBe(Number(firstJson.timestamp) + 1);
			expect(firstJson.sign).toBe(expectedSign(firstJson.timestamp));
			expect(secondJson.sign).toBe(expectedSign(secondJson.timestamp));
			// 重试的一直是同一条消息。
			expect((second.json as { content: { text: string } }).content.text).toBe("retry");
		});

		it("队列里存的请求体不含时间戳和签名", async () => {
			const run = await source.run();
			await run.text("stored");
			await request(1);
			expect(await queuedBody(run.runId)).toEqual(textMessage("stored", false));
		});

		it("发送测试消息也带签名", async () => {
			const res = await testMessage("ops");
			expect(res.status).toBe(200);
			const sent = await request(1);
			const json = sent.json as SignedJson;
			expect(json.timestamp).toBe(secondOf(sent.at as Date));
			expect(json.sign).toBe(expectedSign(json.timestamp));
		});

		it("原始消息里用户自己写了同名的 timestamp、sign：以平台算的为准", async () => {
			const run = await source.run();
			await run.raw({ msg_type: "text", content: { text: "x" }, timestamp: "1", sign: "user" });
			const sent = await request(1);
			const json = sent.json as SignedJson;
			expect(json.timestamp).not.toBe("1");
			expect(json.sign).toBe(expectedSign(json.timestamp));
		});
	});

	describe("没登记签名密钥的机器人", () => {
		it("发出去的请求体和改动前逐字节相同：没有时间戳和签名", async () => {
			await api.createFeishuBot("plain", feishu.webhookUrl("plain-token"));
			const run = await source.run();
			await run.text("plain", { bot: "plain" });
			const sent = await request(1);
			// 改动前 feishu-client 发的就是 `JSON.stringify(队列里的请求体)`：队列里的那份和入队时一样
			// （textMessage 组装的），发出去的原文也就和改动前逐字节相同。
			const stored = await queuedBody(run.runId);
			expect(stored).toEqual(textMessage("plain", false));
			expect(sent.body).toBe(JSON.stringify(stored));
			expect(sent.json).not.toHaveProperty("timestamp");
			expect(sent.json).not.toHaveProperty("sign");
		});

		it("用户在原始消息里自己写的 timestamp、sign 原样发出", async () => {
			await api.createFeishuBot("plain", feishu.webhookUrl("plain-token"));
			const run = await source.run();
			await run.raw(
				{ msg_type: "text", content: { text: "x" }, timestamp: "1", sign: "user" },
				{ bot: "plain" },
			);
			const sent = await request(1);
			expect(sent.json).toMatchObject({ timestamp: "1", sign: "user" });
		});
	});
});
