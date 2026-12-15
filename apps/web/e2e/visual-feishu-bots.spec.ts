// 视觉回归：飞书机器人页。基线在 e2e/__screenshots__/visual-feishu-bots.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { expect, test } from "./fixtures";
import {
	createFeishuBot,
	createScenario,
	failRun,
	publishPackage,
	scenarioUsing,
	setRunNotification,
} from "./support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("飞书机器人：列表与测试结果", async ({ page, controlPlane, connectAgent, feishu }) => {
	await createFeishuBot(
		controlPlane,
		"压测群",
		feishu.webhookUrl("4f9a8c71-e2b0-43d6-9a55-0a1b2c3d4e5f"),
	);
	await createFeishuBot(
		controlPlane,
		"告警群",
		feishu.webhookUrl("7d02c1b9-5e3a-4c88-b6f1-9e8d7c6b5a40"),
	);
	await createFeishuBot(
		controlPlane,
		"日报群",
		feishu.webhookUrl("c3a1e9d4-0b7f-4a52-8d6e-1f2a3b4c5d6e"),
	);

	// 投递：压测群的消息送达；告警群的消息遇到 HTTP 503，在等重试（积压 1 条）；日报群还没有投递。
	// 消息来源是运行通知（只在失败或取消时发）：场景的节点失败，运行结束时向机器人发一张卡片。
	feishu.replyTo("7d02c1b9-5e3a-4c88-b6f1-9e8d7c6b5a40", { status: 503 });
	await publishPackage(controlPlane);
	const agent = await connectAgent({ name: "agent-a" });
	for (const bot of ["压测群", "告警群"]) {
		const scenario = await createScenario(controlPlane, bot, scenarioUsing("agent-a"));
		await setRunNotification(controlPlane, scenario, { bot });
		await failRun(controlPlane, agent, scenario);
	}

	await page.goto("/feishu-bots");
	const result = (name: string) => page.getByRole("row", { name: new RegExp(`^${name}`) });
	await expect(result("压测群")).toContainText("已送达", { timeout: 15_000 });
	await expect(result("告警群")).toContainText("投递失败", { timeout: 15_000 });
	await result("压测群").getByRole("button", { name: "发送测试消息" }).click();
	await expect(result("压测群")).toContainText("测试消息已送达");
	feishu.reply({ code: 19024, msg: "Key Words Not Found" });
	await result("告警群").getByRole("button", { name: "发送测试消息" }).click();
	await expect(result("告警群")).toContainText("飞书错误码 19024");

	await expect(page).toHaveScreenshot("feishu-bots.png");
});

test("飞书机器人：登记弹窗", async ({ page }) => {
	await page.goto("/feishu-bots");
	await page.getByRole("button", { name: "登记机器人" }).click();
	const dialog = page.getByRole("dialog", { name: "登记飞书机器人" });
	await dialog.getByLabel("名称").fill("压测群");
	await dialog.getByLabel("Webhook 地址").fill("ftp://feishu.example/hook/1");
	await dialog.getByLabel("名称").focus();
	await expect(dialog).toContainText("Webhook 地址必须是 http 或 https 地址");
	await expect(page).toHaveScreenshot("feishu-bots-register.png");
});

test("飞书机器人：还没有登记", async ({ page }) => {
	await page.goto("/feishu-bots");
	await expect(page.getByRole("region", { name: "还没有登记飞书机器人" })).toBeVisible();
	await expect(page).toHaveScreenshot("feishu-bots-empty.png");
});
