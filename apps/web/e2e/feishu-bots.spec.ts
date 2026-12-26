import { signInAs } from "./agent-admin-support";
import { type E2eFixtures, expect, test } from "./fixtures";
import {
	createFeishuBot,
	createScenario,
	failRun,
	publishPackage,
	scenarioUsing,
	setRunNotification,
} from "./support";

// 飞书机器人管理页（ADR 0020）：登记、Webhook 地址打码、替换、删除、发送测试消息。
// 机器人的 Webhook 地址指向假的飞书服务（fixtures 的 feishu），它记录收到的请求、按测试指定的状态码和 code 应答。
// 最近一次投递和积压条数（#230）：页面每 5 秒重新查询一次，等它们出现用较长的等待上限。

const SECRET = "tok-4f9a8c71-e2b0-43d6-9a55-0a1b2c3d4e5f";

// 表格各列的位置：名称、Webhook 地址、签名（#478）、最近投递、积压、登记时间、测试结果（管理范围才有）、操作。
const CELL = { webhook: 1, signature: 2, lastDelivery: 3, backlog: 4, testResult: 6 } as const;

const row = (page: import("@playwright/test").Page, name: string) =>
	page
		.getByRole("table", { name: "飞书机器人列表" })
		.getByRole("row", { name: new RegExp(`^${name}`) });

test("还没有机器人时显示空状态和登记入口；侧边栏主导航、命令面板、快捷键 G F 都能到这个页面", async ({
	page,
}) => {
	await page.goto("/p/default");
	// #1413 D-11 方案 A：飞书机器人放回侧边栏主导航（节点包管理之后、开发文档之前）；命令面板的「跳转」分组和 G F 快捷键照旧。
	const nav = page.getByRole("navigation", { name: "主导航" });
	await expect(nav.getByRole("link", { name: "飞书机器人" })).toBeVisible();
	await expect(nav.getByRole("link")).toHaveText([
		"工作台",
		"场景",
		"运行",
		"Agent",
		"节点包",
		"飞书机器人",
		"文档",
	]);
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await palette.getByRole("combobox", { name: "命令" }).fill("飞书机器人");
	await palette.getByRole("option", { name: /飞书机器人/ }).click();
	await expect(page).toHaveURL(/\/feishu-bots$/);
	await expect(page.getByRole("heading", { name: "飞书机器人", exact: true })).toBeVisible();
	const empty = page.getByRole("region", { name: "还没有登记飞书机器人" });
	await expect(empty).toContainText("Agent 不需要访问外网");
	await expect(empty).toContainText("安全设置推荐选「签名校验」");

	await page.goto("/p/default");
	// `goto` 在 load 事件就返回了，应用这时还没有渲染（#app 是空的，页面在等第一次渲染）；这时按的键没有人接，
	// 「G F」要有两个键：等控制台页渲染出来再按（#623）。
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
	await page.keyboard.press("g");
	await page.keyboard.press("f");
	await expect(page).toHaveURL(/\/feishu-bots$/);
});

test("登记：填名称和 Webhook 地址，列表里只显示打码的地址", async ({ page, feishu }) => {
	await page.goto("/feishu-bots");
	await page.getByRole("button", { name: "登记机器人" }).click();
	const dialog = page.getByRole("dialog", { name: "登记飞书机器人" });
	await expect(dialog.getByLabel("名称")).toBeFocused();
	await dialog.getByLabel("名称").fill("压测群");
	await dialog.getByLabel("Webhook 地址").fill(feishu.webhookUrl(SECRET));
	await dialog.getByRole("button", { name: "登记" }).click();

	await expect(dialog).toBeHidden();
	const bot = row(page, "压测群");
	await expect(bot).toBeVisible();
	const masked = await bot.getByRole("cell").nth(CELL.webhook).textContent();
	expect(masked).toMatch(/^http:\/\/127\.0.*4e5f$/);
	expect(masked).not.toContain(SECRET);
	await expect(page.locator("body")).not.toContainText(SECRET);
	await expect(bot.getByRole("cell").nth(CELL.testResult)).toHaveText("未测试");
	// 登记后页面上的操作：header 里有「登记机器人」，列表在表格里。
	await expect(page.getByRole("heading", { name: "飞书机器人", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "登记机器人" })).toBeVisible();
});

test("登记：输入过程中不报错，离开输入框才提示；提交按钮一直可点，空着提交时错误写在字段下并把焦点放回去；名称重复的原因写在弹窗里、不发通知", async ({
	page,
	controlPlane,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await page.goto("/feishu-bots");
	await page.getByRole("button", { name: "登记机器人" }).click();
	const dialog = page.getByRole("dialog", { name: "登记飞书机器人" });
	const submit = dialog.getByRole("button", { name: "登记", exact: true });
	const name = dialog.getByLabel("名称");
	const webhook = dialog.getByLabel("Webhook 地址");
	await expect(submit).toBeEnabled();
	await expect(webhook).toHaveAttribute("type", "url");

	await name.fill("压测群");
	await webhook.pressSequentially("h");
	await expect(webhook).not.toHaveAttribute("aria-invalid", "true");
	await expect(dialog).not.toContainText("必须是 http 或 https 地址");
	await webhook.pressSequentially("ttp://x");
	await expect(dialog).not.toContainText("必须是 http 或 https 地址");

	await webhook.fill("ftp://feishu.example/hook/1");
	await name.focus();
	const problem = dialog.getByText("Webhook 地址必须是 http 或 https 地址");
	await expect(problem).toBeVisible();
	await expect(webhook).toHaveAttribute("aria-invalid", "true");
	await expect(webhook).toHaveAttribute(
		"aria-describedby",
		(await problem.getAttribute("id")) ?? "",
	);
	await expect(submit).toBeEnabled();

	await webhook.fill(feishu.webhookUrl("b"));
	await expect(problem).toBeHidden();
	await expect(webhook).not.toHaveAttribute("aria-invalid", "true");
	await webhook.fill("http://feishu.example/hook 1");
	await expect(dialog).toContainText("Webhook 地址不能含空白字符");

	await name.fill("");
	await webhook.fill("");
	await submit.click();
	await expect(dialog.getByText("填写机器人名称")).toBeVisible();
	await expect(name).toBeFocused();
	await name.fill("压测群");
	await submit.click();
	await expect(dialog.getByText("填写 Webhook 地址")).toBeVisible();
	await expect(webhook).toBeFocused();

	await webhook.fill(feishu.webhookUrl("b"));
	await submit.click();
	await expect(dialog.getByRole("alert")).toHaveText(
		"这个项目里已有飞书机器人「压测群」，名称不能重复",
	);
	await expect(dialog).toBeVisible();
	await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);

	await name.fill("告警群");
	await submit.click();
	await expect(dialog).toBeHidden();
	await expect(page.getByRole("table", { name: "飞书机器人列表" }).getByRole("row")).toHaveCount(3);
});

test("登记之后焦点落到新的那一行；删除之后焦点落到相邻的一行，最后一行删掉后回到页面标题", async ({
	page,
	feishu,
}) => {
	await page.goto("/feishu-bots");
	const register = async (button: string, bot: string, hook: string) => {
		await page.getByRole("button", { name: button }).click();
		const dialog = page.getByRole("dialog", { name: "登记飞书机器人" });
		await dialog.getByLabel("名称").fill(bot);
		await dialog.getByLabel("Webhook 地址").fill(feishu.webhookUrl(hook));
		await dialog.getByRole("button", { name: "登记", exact: true }).click();
		await expect(dialog).toBeHidden();
		await expect(row(page, bot).getByRole("button", { name: "发送测试消息" })).toBeFocused();
	};
	await register("登记机器人", "压测群", "a");
	await register("登记机器人", "告警群", "b");

	await row(page, "压测群").getByRole("button", { name: "删除" }).click();
	await page
		.getByRole("dialog", { name: "删除飞书机器人「压测群」？" })
		.getByRole("button", { name: "删除", exact: true })
		.click();
	await expect(row(page, "压测群")).toHaveCount(0);
	await expect(row(page, "告警群").getByRole("button", { name: "发送测试消息" })).toBeFocused();

	await row(page, "告警群").getByRole("button", { name: "删除" }).click();
	await page
		.getByRole("dialog", { name: "删除飞书机器人「告警群」？" })
		.getByRole("button", { name: "删除", exact: true })
		.click();
	await expect(page.getByRole("heading", { name: "飞书机器人", level: 1 })).toBeFocused();
});

test("发送测试消息：把一条固定文本发到 Webhook 地址里的主机，结果立即显示在这一行", async ({
	page,
	controlPlane,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("hook-1"));
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");

	await bot.getByRole("button", { name: "发送测试消息" }).click();
	await expect(bot.getByRole("cell").nth(CELL.testResult)).toHaveText("测试消息已送达");
	expect(feishu.requests).toHaveLength(1);
	expect(feishu.requests[0]?.path).toBe("/open-apis/bot/v2/hook/hook-1");
	expect(feishu.requests[0]?.json).toMatchObject({
		msg_type: "text",
		content: { text: expect.stringContaining("压测群") },
	});
});

test("发送测试消息失败：飞书的错误码翻译成中文原因和下一步，错误信息里的地址打码", async ({
	page,
	controlPlane,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl(SECRET));
	await page.goto("/feishu-bots");
	const result = row(page, "压测群").getByRole("cell").nth(CELL.testResult);
	const send = row(page, "压测群").getByRole("button", { name: "发送测试消息" });

	for (const [reply, expected] of [
		[
			{ code: 19021 },
			[
				"测试失败",
				"飞书群里的机器人开启了「签名校验」",
				"下一步：",
				"改用「自定义关键词」或「IP 白名单」",
				"飞书错误码 19021",
			],
		],
		[{ code: 19022 }, ["控制面的出口 IP 不在", "IP 白名单", "飞书错误码 19022"]],
		[{ code: 19024 }, ["没有飞书群里这个机器人设置的关键词", "飞书错误码 19024"]],
		// 原因里已经写了错误码（「（错误码 9499）」、认不出的「飞书返回了错误码 N」）：小字只写 HTTP 状态码，错误码不写第二遍（#1079）。
		[{ status: 400, code: 9499 }, ["请求格式不对（错误码 9499）", "HTTP 400"]],
		[
			{ code: 12345, msg: "something odd" },
			["飞书返回了错误码 12345：something odd", "自定义机器人使用指南", "HTTP 200"],
		],
		// 飞书的错误说明里带着完整地址时，页面上也是打码的。
		[{ code: 777, msg: `bad hook ${feishu.webhookUrl(SECRET)}` }, ["飞书返回了错误码 777"]],
	] as const) {
		feishu.reply(reply);
		await send.click();
		for (const text of expected) await expect(result).toContainText(text);
		await expect(result).not.toContainText(SECRET);
		const code = "code" in reply ? reply.code : undefined;
		await expect(result).toContainText(`错误码 ${code}`);
		// 每个错误码在这一格里只出现一次。
		expect((await result.textContent())?.split(`${code}`).length).toBe(2);
	}
});

test("发送测试消息失败：连不上主机时写出主机和下一步", async ({ page, controlPlane, feishu }) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("closed"));
	await feishu.close();
	await page.goto("/feishu-bots");
	await row(page, "压测群").getByRole("button", { name: "发送测试消息" }).click();
	const result = row(page, "压测群").getByRole("cell").nth(CELL.testResult);
	await expect(result).toContainText("无法连接 127.0.0.1");
	await expect(result).toContainText("防火墙");
	await expect(result).not.toContainText("closed");
});

test("替换地址：弹窗里看不到原来的地址，只能整个替换；之后的测试消息发往新地址", async ({
	page,
	controlPlane,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("old-token-1234"));
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");
	await bot.getByRole("button", { name: "发送测试消息" }).click();
	await expect(bot.getByRole("cell").nth(CELL.testResult)).toHaveText("测试消息已送达");

	await bot.getByRole("button", { name: "替换地址" }).click();
	const dialog = page.getByRole("dialog", { name: "替换「压测群」的 Webhook 地址" });
	await expect(dialog.getByLabel("新的 Webhook 地址")).toHaveValue("");
	await expect(dialog).not.toContainText("old-token");
	await dialog.getByLabel("新的 Webhook 地址").fill(feishu.webhookUrl("new-token-5678"));
	await dialog.getByRole("button", { name: "替换" }).click();
	await expect(dialog).toBeHidden();

	// 旧的测试结果不再适用。
	await expect(bot.getByRole("cell").nth(CELL.testResult)).toHaveText("未测试");
	await bot.getByRole("button", { name: "发送测试消息" }).click();
	await expect(bot.getByRole("cell").nth(CELL.testResult)).toHaveText("测试消息已送达");
	expect(feishu.requests.map((r) => r.path)).toEqual([
		"/open-apis/bot/v2/hook/old-token-1234",
		"/open-apis/bot/v2/hook/new-token-5678",
	]);
	await expect(page.locator("body")).not.toContainText("new-token");
});

test("删除：确认后从列表里消失；取消则保留", async ({ page, controlPlane, feishu }) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await createFeishuBot(controlPlane, "告警群", feishu.webhookUrl("b"));
	await page.goto("/feishu-bots");

	await row(page, "压测群").getByRole("button", { name: "删除" }).click();
	const dialog = page.getByRole("dialog", { name: "删除飞书机器人「压测群」？" });
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(dialog).toBeHidden();
	await expect(row(page, "压测群")).toBeVisible();

	await row(page, "压测群").getByRole("button", { name: "删除" }).click();
	await dialog.getByRole("button", { name: "删除", exact: true }).click();
	await expect(row(page, "压测群")).toHaveCount(0);
	await expect(row(page, "告警群")).toBeVisible();
});

test("删除前列出引用这个机器人的场景：每个场景可以点开，引用它的节点也列出；删除不受影响", async ({
	page,
	controlPlane,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await createFeishuBot(controlPlane, "告警群", feishu.webhookUrl("b"));
	await publishPackage(controlPlane, { name: "alerts", version: "1.0.0", nodes: alertNodes });
	const alert = (id: string, bot: string) => ({
		id,
		kind: "package",
		package: "alerts",
		node: "alert",
		inputs: { bot },
	});
	const scenario = await createScenario(controlPlane, "订单压测", {
		default_agent: "runner",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			alert("start", "压测群"),
			alert("end", "压测群"),
		],
		edges: [
			{ from: "entry", to: "start", kind: "chain" },
			{ from: "start", to: "end", kind: "chain" },
		],
		packages: { alerts: "1.0.0" },
	});
	await page.goto("/feishu-bots");

	// 没有场景引用的机器人：对话框里说明没有引用。
	await row(page, "告警群").getByRole("button", { name: "删除" }).click();
	const unused = page.getByRole("dialog", { name: "删除飞书机器人「告警群」？" });
	await expect(unused).toContainText("没有场景引用这个机器人");
	await unused.getByRole("button", { name: "取消" }).click();

	await row(page, "压测群").getByRole("button", { name: "删除" }).click();
	const dialog = page.getByRole("dialog", { name: "删除飞书机器人「压测群」？" });
	const used = dialog.getByRole("list", { name: "引用这个机器人的场景" });
	await expect(used.getByRole("listitem")).toHaveCount(1);
	await expect(used.getByRole("link", { name: "订单压测" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${scenario}`,
	);
	await expect(used).toContainText("节点 start 的输入 bot、节点 end 的输入 bot");
	await expect(dialog).toContainText("删除后这些节点的输入选的机器人不存在");
	// 只有节点引用它：不写运行通知的那段（#1078）。
	await expect(dialog).not.toContainText("运行通知的设置");

	await dialog.getByRole("button", { name: "删除", exact: true }).click();
	await expect(row(page, "压测群")).toHaveCount(0);
});

/** alerts 的节点类型：alert 的 bot 是「飞书机器人」类型的输入（sfly build 的标记）。 */
const alertNodes = [
	{
		name: "alert",
		title: "告警",
		entry: "alerts:alert",
		inputs: {
			type: "object",
			properties: { bot: { type: "string", "x-sfly-type": "feishu_bot" } },
			required: ["bot"],
		},
		outputs: { type: "object", properties: {} },
	},
];

/**
 * 一个会失败的运行，失败时（运行通知，触发条件取默认的「仅失败」）向这个机器人发一张卡片：投递的消息来源。
 * 运行通知只在失败或取消时发（#446），所以要有节点包和 Agent 让节点失败。
 */
async function failedNotifiedRun(
	{ controlPlane, connectAgent }: Pick<E2eFixtures, "controlPlane" | "connectAgent">,
	bot: string,
): Promise<void> {
	await publishPackage(controlPlane);
	const agent = await connectAgent({ name: "agent-a" });
	const id = await createScenario(controlPlane, "通知", scenarioUsing("agent-a"));
	await setRunNotification(controlPlane, id, { bot });
	await failRun(controlPlane, agent, id);
}
const POLL_WAIT = { timeout: 15_000 };

test("最近投递和积压：登记之后尚无投递；消息送达后显示已送达和时间，积压为 0", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");
	await expect(bot.getByRole("cell").nth(CELL.lastDelivery)).toHaveText("尚无投递");
	await expect(bot.getByRole("cell").nth(CELL.backlog)).toHaveText("0");

	await failedNotifiedRun({ controlPlane, connectAgent }, "压测群");

	const last = bot.getByRole("cell").nth(CELL.lastDelivery);
	await expect(last).toContainText("已送达", POLL_WAIT);
	await expect(last).toContainText("01-01 08:00");
	await expect(bot.getByRole("cell").nth(CELL.backlog)).toHaveText("0");
	expect(feishu.requests).toHaveLength(1);
});

test("可重试的失败：最近投递是失败的原因，积压是还在排队的条数；飞书恢复后重试送达", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
	clock,
}) => {
	feishu.reply({ status: 503 });
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await failedNotifiedRun({ controlPlane, connectAgent }, "压测群");
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");
	const last = bot.getByRole("cell").nth(CELL.lastDelivery);
	const backlog = bot.getByRole("cell").nth(CELL.backlog);

	await expect(last).toContainText("投递失败", POLL_WAIT);
	await expect(last).toContainText("飞书服务暂时不可用（HTTP 503）");
	await expect(last).toContainText("下一步：");
	await expect(backlog).toHaveText("1 条");

	// 控制面时间过了退避的 1 秒：重试，这次送达。
	clock.advance(1000);
	await expect(last).toContainText("已送达", POLL_WAIT);
	await expect(backlog).toHaveText("0");
	expect(feishu.requests).toHaveLength(2);
});

test("不可重试的失败：最近投递写着中文原因和下一步，不再排队，页面上没有 Webhook 地址的令牌", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	feishu.reply({ code: 19024, msg: `Key Words Not Found ${feishu.webhookUrl(SECRET)}` });
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl(SECRET));
	await failedNotifiedRun({ controlPlane, connectAgent }, "压测群");
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");
	const last = bot.getByRole("cell").nth(CELL.lastDelivery);

	await expect(last).toContainText("投递失败", POLL_WAIT);
	await expect(last).toContainText("没有飞书群里这个机器人设置的关键词");
	await expect(last).toContainText("下一步：");
	await expect(bot.getByRole("cell").nth(CELL.backlog)).toHaveText("0");
	await expect(page.locator("body")).not.toContainText(SECRET);
});

test("删除机器人：它还在排队的消息被丢弃，积压清零；同名重新登记后没有旧的记录", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	feishu.replyAlways({ status: 503 });
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await failedNotifiedRun({ controlPlane, connectAgent }, "压测群");
	await page.goto("/feishu-bots");
	await expect(row(page, "压测群").getByRole("cell").nth(CELL.backlog)).toHaveText(
		"1 条",
		POLL_WAIT,
	);

	await row(page, "压测群").getByRole("button", { name: "删除" }).click();
	await page
		.getByRole("dialog", { name: "删除飞书机器人「压测群」？" })
		.getByRole("button", { name: "删除", exact: true })
		.click();
	await expect(row(page, "压测群")).toHaveCount(0);

	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await page.reload();
	const bot = row(page, "压测群");
	await expect(bot.getByRole("cell").nth(CELL.lastDelivery)).toHaveText("尚无投递");
	await expect(bot.getByRole("cell").nth(CELL.backlog)).toHaveText("0");
});

test("长名称与长 Webhook：名称列是唯一铺满剩余宽度的列，最多两行；1280/1920 下「删除」都在面板内可点", async ({
	page,
	controlPlane,
	feishu,
}) => {
	// 64 个字符（名称上限）：40 个中文 + 24 个不含空格的英文，两处都要能折行、最多两行。
	const longName = `华东大区订单履约链路夜间值班告警群（含支付/库存/物流三方值班同学与升级联系人）${"OpsAlertNightShiftPagerG"}`;
	await createFeishuBot(
		controlPlane,
		longName,
		feishu.webhookUrl("a").concat(`/hook/${"x".repeat(160)}`),
	);
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("b"));

	const measure = async (width: number) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/feishu-bots");
		const table = page.getByRole("table", { name: "飞书机器人列表" });
		await expect(table.getByRole("row")).toHaveCount(3);
		return table.evaluate((el) => {
			const headers = [...el.querySelectorAll("th")];
			const rows = [...el.querySelectorAll("tbody tr")].map(
				(tr) => tr.getBoundingClientRect().height,
			);
			const cells = headers.map((th) => Math.round(th.getBoundingClientRect().width));
			const panel = el.closest("section")?.getBoundingClientRect();
			const deletes = [...el.querySelectorAll("tbody tr")].map((tr) => {
				const button = [...tr.querySelectorAll("button")].find(
					(b) => (b.textContent ?? "").trim() === "删除",
				);
				const box = button?.getBoundingClientRect();
				return box
					? {
							left: box.left,
							right: box.right,
							top: box.top,
							bottom: box.bottom,
							visible: box.width > 0,
						}
					: null;
			});
			return {
				cells,
				rows,
				tableWidth: el.getBoundingClientRect().width,
				panel: panel
					? { left: panel.left, right: panel.right, top: panel.top, bottom: panel.bottom }
					: null,
				deletes,
			};
		});
	};
	const narrow = await measure(1280);
	const wide = await measure(1920);
	// 名称（0）是唯一的 grow 列：吃掉多出来的宽度；Webhook（1）≥ 240、最近投递（3）≥ 160，其余列按内容收紧。
	for (const [label, shot] of [
		["1280", narrow],
		["1920", wide],
	] as const) {
		expect(shot.cells[0] ?? 0, `${label} 名称列宽`).toBeGreaterThanOrEqual(160);
		expect(shot.cells[1] ?? 0, `${label} Webhook 列宽`).toBeGreaterThanOrEqual(240);
		expect(shot.cells[3] ?? 0, `${label} 最近投递列宽`).toBeGreaterThanOrEqual(160);
		// 长名称最多两行 + 上下 12px 内边距：整行高不超过 80px（修复前一字一行 221px）。
		for (const rowHeight of shot.rows) expect(rowHeight, `${label} 行高`).toBeLessThanOrEqual(80);
		// 表格铺满面板，最后一列「删除」在面板内可见可点。
		expect(shot.tableWidth).toBeGreaterThan((shot.panel?.right ?? 0) - (shot.panel?.left ?? 0) - 4);
		for (const box of shot.deletes) {
			expect(box, `${label} 删除按钮`).not.toBeNull();
			expect(box?.visible).toBe(true);
			expect(box?.right ?? 0, `${label} 删除按钮右缘在面板内`).toBeLessThanOrEqual(
				shot.panel?.right ?? 0,
			);
			expect(box?.left ?? 0, `${label} 删除按钮左缘在面板内`).toBeGreaterThanOrEqual(
				shot.panel?.left ?? 0,
			);
		}
	}
	expect(wide.cells[0] ?? 0).toBeGreaterThan((narrow.cells[0] ?? 0) + 300);
	// Webhook、签名、最近投递、积压、登记时间、测试结果按内容收紧，宽度不随窗口变；操作列在窄屏两行（216）与宽屏一行（344）是两套排法。
	expect(wide.cells.slice(1, 7)).toEqual(narrow.cells.slice(1, 7));

	// 长名称的全文在 DOM 里和悬停提示里；1280 下点得到「删除」。
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto("/feishu-bots");
	const longRow = row(page, longName.slice(0, 12));
	await expect(longRow.getByRole("cell").first().locator("[title]")).toHaveAttribute(
		"title",
		longName,
	);
	await expect(longRow.getByRole("cell").first()).toContainText(longName);
	await longRow.getByRole("button", { name: "删除" }).click();
	await expect(page.getByRole("dialog", { name: `删除飞书机器人「${longName}」？` })).toBeVisible();
	await page.keyboard.press("Escape");
});

test("没有「管理」范围的成员只看列表：不显示登记、替换、删除、发送测试消息和测试结果，页头写明要「管理」（#1074）", async ({
	page,
	controlPlane,
	feishu,
}) => {
	const manageOnly = "登记、修改机器人和发送测试消息要项目的「管理」范围。";
	// 空状态：编辑者、只读成员都没有「登记机器人」。
	for (const [login, role] of [
		["bob", "editor"],
		["carol", "read_only"],
	] as const) {
		await signInAs(page.context(), controlPlane, { login, role });
		await page.goto("/feishu-bots");
		await expect(page.getByRole("region", { name: "还没有登记飞书机器人" })).toBeVisible();
		await expect(page.getByText(manageOnly)).toBeVisible();
		await expect(page.getByRole("button", { name: "登记机器人" })).toHaveCount(0);
	}

	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl(SECRET));
	for (const [login, role] of [
		["bob", "editor"],
		["carol", "read_only"],
	] as const) {
		await signInAs(page.context(), controlPlane, { login, role });
		await page.goto("/feishu-bots");
		const bot = row(page, "压测群");
		await expect(bot).toBeVisible();
		await expect(bot.getByRole("cell").nth(CELL.webhook)).toContainText("4e5f");
		await expect(page.getByRole("button", { name: "登记机器人" })).toHaveCount(0);
		for (const name of ["发送测试消息", "替换地址", "删除"]) {
			await expect(bot.getByRole("button", { name })).toHaveCount(0);
		}
		await expect(page.getByRole("columnheader", { name: "测试结果" })).toHaveCount(0);
	}

	// 项目管理员照旧都有，页头没有这句说明。
	await signInAs(page.context(), controlPlane, { login: "dora", role: "project_admin" });
	await page.goto("/feishu-bots");
	const bot = row(page, "压测群");
	for (const name of ["发送测试消息", "替换地址", "删除"]) {
		await expect(bot.getByRole("button", { name })).toBeVisible();
	}
	await expect(page.getByRole("button", { name: "登记机器人" })).toBeVisible();
	await expect(page.getByText(manageOnly)).toHaveCount(0);
});
