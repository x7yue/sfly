// 控制面关闭时的投递（#896）：开始关闭之后不再发新的请求。投递循环在发之前要查队首和机器人，开始关闭时如果它正停在查询上，
// 查询回来之后也不能再发：这时发出的请求可能赶不上宽限期被中断，飞书已经收到，重启后又重复。
// 真实 PostgreSQL；机器人查询换成可以暂停的替身，飞书客户端换成只计数的替身。
import { afterAll, beforeAll, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { feishuMessages } from "../src/db/schema.js";
import type { FeishuBot, FeishuBots } from "../src/feishu/feishu-bots.js";
import type { FeishuClient, FeishuSendResult } from "../src/feishu/feishu-client.js";
import { FeishuDelivery } from "../src/feishu/feishu-delivery.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { eventually } from "./support/eventually.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

let testDb: TestDatabase;
let database: ReturnType<typeof openDatabase>;
beforeAll(async () => {
	testDb = await createTestDatabase();
	database = openDatabase(testDb.url, () => {});
	await database.migrate();
});
afterAll(async () => {
	await database.close();
	await testDb.drop();
});

it("开始关闭时投递循环正停在查机器人上：查询回来之后不发，消息留在队列里", async () => {
	const clock = new ManualClock(new Date("2026-11-29T00:00:00Z"));
	await database.db.insert(feishuMessages).values({
		projectId: DEFAULT_PROJECT,
		botName: "ops",
		source: "notify",
		runId: null,
		body: { msg_type: "text", content: { text: "n" } },
		enqueuedAt: clock.now(),
	});
	const bot: FeishuBot = {
		name: "ops",
		webhookUrl: "http://127.0.0.1:9/hook",
		signatureSecret: null,
		createdAt: clock.now(),
		lastDelivery: null,
	};
	let lookups = 0;
	let release: () => void = () => {};
	const paused = new Promise<void>((resolve) => {
		release = resolve;
	});
	const bots = {
		get: async () => {
			lookups += 1;
			await paused;
			return bot;
		},
	} as unknown as FeishuBots;
	let sends = 0;
	const client = {
		closed: false,
		send: async (): Promise<FeishuSendResult> => {
			sends += 1;
			return { ok: true, httpStatus: 200 };
		},
	} as unknown as FeishuClient;
	const delivery = new FeishuDelivery({
		db: database.db,
		clock,
		bots,
		client,
		logs: { appendSystem: async () => {} },
		onError: (error) => {
			throw error;
		},
	});

	// 不等这一轮：投递循环停在查机器人上，要等它 paused 放行才结束。
	void delivery.wake();
	await eventually(() => expect(lookups).toBe(1));
	delivery.close();
	const settled = delivery.settle(3000);
	release();
	await settled;
	await delivery.idle();

	expect(sends).toBe(0);
	const rows = await database.db.select({ status: feishuMessages.status }).from(feishuMessages);
	expect(rows.map((r) => r.status)).toEqual(["queued"]);
});
