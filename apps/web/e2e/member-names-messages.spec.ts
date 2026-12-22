import type { Locator, Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import {
	editHeadDocument,
	renameFeishuBotInDb,
	renamePresetInDb,
	renameSecretInDb,
} from "../../server/test/support/legacy-artifacts.js";
import {
	editorDocument,
	inspector,
	nodeCard,
	openEditor,
	revealNodes,
	zoomPastLod,
} from "./editor-support";
import { type E2eFixtures, expect, test } from "./fixtures";
import {
	Coverage,
	expectField,
	expectFieldAttribute,
	type Field,
	memberField,
	shown,
} from "./member-fields";
import { createRunPreset, setProjectSecret } from "./run-presets-support";
import {
	box,
	createFeishuBot,
	createScenario,
	publishPackage,
	scenarioUsing,
	setRunNotification,
} from "./support";

// 成员写的名字（#714 第 3 部分，第 1 轮复审）在句子里：运行通知的告警和状态、密钥引用的提示和读屏名称、预设失效的通知、
// 共用包（@sfly/orchestration）写的拒绝原因和静态检查的警告。库里的旧值（直接写进库里造：接口现在会拒绝）照 #699 的做法显示，
// 名字在自己的边界上按字段表处理：跟在「、（后面的零宽连接符写出来，名称里的制表符写出来。每个区域经 `expectField` 先定位到
// 这个字段的可见转写，再查有没有原样留下的有害字符；用例末尾核对「字段 × 区域」每格都断言过。

const region = (name: string, locator: Locator) => ({ name, locator });
const toast = (page: Page, text: string) =>
	page.locator("[data-sonner-toast]").filter({ hasText: text });

/**
 * 控制面写好的句子（「…飞书机器人「<名字>」…」）里，机器人名称是自己一段：名字开头的零宽连接符紧跟在「「」后面，也按名字开头
 * 写出来（`⟨U+200D⟩`）。整句一段时它跟在看得见的「「」后面，判为合法位置，不写出来：这条断言区分「分段」和「整句」。
 */
async function expectBotSplitOut(where: { name: string; locator: Locator }, bot: Field) {
	await expect
		.poll(() => where.locator.evaluate((el) => el.textContent ?? ""), {
			message: `${where.name}里机器人名称没有单独一段（「「」后面不是 U+200D 的写法）`,
		})
		.toContain(`飞书机器人「${shown(bot)}」`);
}

test("运行通知：机器人已删除时，运行通知弹窗里的告警和运行抽屉里的「未发送」写的机器人名称", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	const BOT = memberField("feishu_bot.name", "已删除的机器人", "旧群");
	const coverage = new Coverage([
		[BOT, "运行通知弹窗的告警"],
		[BOT, "触发前检查的警告"],
		[BOT, "运行抽屉的运行通知"],
	]);
	await publishPackage(controlPlane);
	const url = feishu.webhookUrl("old-token");
	await createFeishuBot(controlPlane, "old", url);
	await renameFeishuBotInDb(controlPlane, "default", "old", BOT.value, url);
	const id = await createScenario(controlPlane, "订单压测", scenarioUsing("agent-a"));
	await setRunNotification(controlPlane, id, { bot: BOT.value });
	const removed = await controlPlane.fetch(
		`/projects/default/feishu-bots/${encodeURIComponent(BOT.value)}`,
		{ method: "DELETE", headers: { ...actAs("tester") } },
	);
	expect(removed.status).toBe(204);

	await page.goto("/orchestrations");
	const card = page.getByRole("article", { name: "订单压测" });
	await card.getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "运行通知…" }).click();
	const dialog = page.getByRole("dialog", { name: "运行通知" });
	await expectField(page, coverage, region("运行通知弹窗的告警", dialog.getByRole("alert")), BOT);
	await page.keyboard.press("Escape");

	const agent = await connectAgent({ name: "agent-a" });
	await card.getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 订单压测" });
	const warning = region(
		"触发前检查的警告",
		drawer
			.getByRole("list", { name: "触发前检查" })
			.getByRole("listitem")
			.filter({ hasText: "还没有登记或已被删除" })
			.last(),
	);
	await expectField(page, coverage, warning, BOT);
	await expectBotSplitOut(warning, BOT);
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await agent.fail(await agent.nextAssign(), "boom");
	const line = drawer.getByRole("region", { name: "运行摘要" }).getByRole("group", {
		name: "运行通知",
	});
	await expect(line).toContainText("未发送");
	await expectField(page, coverage, region("运行抽屉的运行通知", line), BOT);
	coverage.verify();
});

/** 机器人名是 `BOT` 的场景「订单压测」，开了运行通知；从场景列表的运行抽屉触发一次，节点失败，返回抽屉里的运行通知那一行。 */
async function failedRunNotifying(
	page: Page,
	{
		controlPlane,
		connectAgent,
		feishu,
	}: Pick<E2eFixtures, "controlPlane" | "connectAgent" | "feishu">,
	bot: Field,
): Promise<Locator> {
	await publishPackage(controlPlane);
	const url = feishu.webhookUrl("old-token");
	await createFeishuBot(controlPlane, "old", url);
	await renameFeishuBotInDb(controlPlane, "default", "old", bot.value, url);
	const id = await createScenario(controlPlane, "订单压测", scenarioUsing("agent-a"));
	await setRunNotification(controlPlane, id, { bot: bot.value });
	const agent = await connectAgent({ name: "agent-a" });
	await page.goto("/orchestrations");
	await page
		.getByRole("article", { name: "订单压测" })
		.getByRole("button", { name: "运行" })
		.click();
	const drawer = page.getByRole("dialog", { name: "运行 · 订单压测" });
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await agent.fail(await agent.nextAssign(), "boom");
	return drawer.getByRole("region", { name: "运行摘要" }).getByRole("group", { name: "运行通知" });
}

test("运行通知投递失败：运行抽屉里失败的原因（控制面写的整句）中的机器人名称单独一段", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	const BOT = memberField("feishu_bot.name", "投递失败的机器人", "失败群");
	const coverage = new Coverage([[BOT, "运行抽屉里投递失败的原因"]]);
	// 不可重试的错误（关键词不匹配）：一次就记为失败。
	feishu.reply({ code: 19024 });
	const line = await failedRunNotifying(page, { controlPlane, connectAgent, feishu }, BOT);
	await expect(line).toContainText("投递失败", { timeout: 15_000 });
	const reason = region("运行抽屉里投递失败的原因", line);
	await expectField(page, coverage, reason, BOT);
	await expectBotSplitOut(reason, BOT);
	coverage.verify();
});

test("运行通知已丢弃：机器人在投递之前被删除，运行抽屉里丢弃的原因中的机器人名称单独一段", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	const BOT = memberField("feishu_bot.name", "被删除的机器人", "丢弃群");
	const coverage = new Coverage([[BOT, "运行抽屉里丢弃的原因"]]);
	// 飞书不响应：消息一直在队列里，删除机器人时被丢弃。
	feishu.reply({ hang: true });
	const line = await failedRunNotifying(page, { controlPlane, connectAgent, feishu }, BOT);
	await expect(line).toContainText("排队中");
	const removed = await controlPlane.fetch(
		`/projects/default/feishu-bots/${encodeURIComponent(BOT.value)}`,
		{ method: "DELETE", headers: { ...actAs("tester") } },
	);
	expect(removed.status).toBe(204);
	await expect(line).toContainText("已丢弃", { timeout: 15_000 });
	const reason = region("运行抽屉里丢弃的原因", line);
	await expectField(page, coverage, reason, BOT);
	await expectBotSplitOut(reason, BOT);
	coverage.verify();
});

test("密钥的引用：触发表单里 secret 参数的占位提示、检查器里取消 secret 的确认、子流程参数的读屏名称和占位提示；名字要写出字符的密钥不进候选", async ({
	page,
	controlPlane,
}) => {
	const SECRET = memberField("secret.name", "默认值引用的密钥", "旧密钥");
	const SUB_SECRET = memberField("secret.name", "子流程参数引用的密钥", "子密钥");
	const SUB_PARAM = memberField("param.name", "子流程的参数名", "子参数");
	const coverage = new Coverage([
		[SECRET, "触发表单的占位提示"],
		[SECRET, "取消 secret 的确认"],
		[SUB_PARAM, "子流程参数的读屏名称"],
		[SUB_SECRET, "子流程参数的占位提示"],
	]);
	await publishPackage(controlPlane);
	// 项目里两个密钥：一个名字是普通文字，一个是库里的旧名字（带要写出来的字符）。
	await setProjectSecret(controlPlane, "plain-token", "fake-ref-plain-1a2b3c");
	await setProjectSecret(controlPlane, "old", "fake-ref-old-1a2b3c");
	await renameSecretInDb(controlPlane.database.url, "default", "old", SECRET.value, "tester");
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "entry") {
				node.params = [
					{ name: "biz_date", type: "string" },
					{ name: "api_token", type: "string", secret: true, secret_ref: SECRET.value },
				];
			}
			if (node.id === "sub_entry") {
				node.params = [
					{ name: "date", type: "string", required: true },
					{ name: SUB_PARAM.value, type: "string", secret: true, secret_ref: SUB_SECRET.value },
				];
			}
		}
	});

	await page.goto("/orchestrations");
	await page.getByRole("article").getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog");
	await expectFieldAttribute(
		coverage,
		region("触发表单的占位提示", drawer.getByRole("textbox", { name: /^api_token/ })),
		"placeholder",
		SECRET,
	);
	await page.keyboard.press("Escape");

	await openEditor(page, id);
	await nodeCard(page, "entry").click();
	const token = inspector(page).getByRole("group", { name: "参数 api_token" });
	// 默认值引用的密钥：候选（`<datalist>`）的文字浏览器原样显示、没法转写，名字要写出字符的密钥不列为候选。
	const ref = token.getByRole("combobox", { name: "默认值引用的项目密钥" });
	const list = token.locator("datalist");
	await expect(ref).toHaveAttribute("list", (await list.getAttribute("id")) ?? "");
	await expect
		.poll(() =>
			list.locator("option").evaluateAll((els) => els.map((el) => el.getAttribute("value"))),
		)
		.toEqual(["plain-token"]);
	await token.getByRole("switch", { name: "secret" }).click();
	await expectField(
		page,
		coverage,
		region(
			"取消 secret 的确认",
			page.getByRole("dialog", { name: "取消参数 api_token 的「secret」标记？" }),
		),
		SECRET,
	);
	await page.keyboard.press("Escape");

	await nodeCard(page, "dispatch").click();
	const field = inspector(page)
		.getByRole("combobox", { name: /^子流程参数 / })
		.last();
	await expectFieldAttribute(
		coverage,
		region("子流程参数的读屏名称", field),
		"aria-label",
		SUB_PARAM,
	);
	await expectField(page, coverage, region("子流程参数的占位提示", field), SUB_SECRET);
	coverage.verify();
});

test("预设失效的通知：恢复旧版本让运行预设失效，通知里列出的预设名称", async ({
	page,
	controlPlane,
}) => {
	const PRESET = memberField("preset.name", "失效的预设", "旧预设");
	const coverage = new Coverage([[PRESET, "预设失效的通知"]]);
	// 第 1 版没有参数 host，第 2 版有；预设按第 2 版存了 host 的值。恢复第 1 版，预设失效。
	const id = await createScenario(controlPlane, "巡检", {
		nodes: [{ id: "entry", kind: "entry", params: [] }],
		edges: [],
		packages: {},
	});
	const saved = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: JSON.stringify({
			base_version: 1,
			document: {
				nodes: [{ id: "entry", kind: "entry", params: [{ name: "host", type: "string" }] }],
				edges: [],
				packages: {},
			},
		}),
	});
	expect(saved.status, await saved.clone().text()).toBe(201);
	const preset = await createRunPreset(controlPlane, id, {
		name: "甲",
		params: [{ name: "host", value: "a" }],
	});
	await renamePresetInDb(controlPlane.database.url, preset, PRESET.value);

	await page.goto(`/orchestrations/${id}/versions`);
	const versions = page.getByRole("list", { name: "版本" });
	await versions
		.getByRole("listitem")
		.filter({ has: page.getByText("v1", { exact: true }) })
		.getByRole("button", { name: "恢复" })
		.click();
	await page
		.getByRole("dialog", { name: "恢复版本 1" })
		.getByRole("button", { name: "恢复为版本 3" })
		.click();
	await expectField(
		page,
		coverage,
		region("预设失效的通知", toast(page, "运行预设已失效")),
		PRESET,
	);
	coverage.verify();
});

test("共用包写的句子：连线被拒绝的通知、节点卡片的警告、检查器的警告列表（节点的显示名称和 ID、注释框的标题）", async ({
	page,
	controlPlane,
}) => {
	const DISPLAY = memberField("node.display_name", "已有出线的节点", "取数");
	const TITLE = memberField("annotation.title", "写错成员的注释框", "框题");
	const coverage = new Coverage([
		[DISPLAY, "连线被拒绝的通知"],
		[DISPLAY, "节点卡片的警告"],
		[TITLE, "检查器的警告列表"],
	]);
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		// 场景没有默认 Agent：fetch 的警告「节点 显示名称（fetch） 没有选择 Agent……」。
		delete (doc as { default_agent?: string }).default_agent;
		for (const node of doc.nodes) if (node.id === "fetch") node.display_name = DISPLAY.value;
		doc.annotations = [{ id: "box", title: TITLE.value, nodes: ["ghost"], subflows: [] }];
	});
	await openEditor(page, id);
	await zoomPastLod(page);
	await revealNodes(page, [nodeCard(page, "fetch"), nodeCard(page, "ping")]);

	// 从已有出线的 fetch 的出口拖线到 ping 的入口上松开：「节点 显示名称（fetch） 已有出线，链不能分叉」。
	const from = await box(
		nodeCard(page, "fetch").locator('.react-flow__handle[data-handleid="chain"].source'),
	);
	const to = await box(
		nodeCard(page, "ping").locator('.react-flow__handle[data-handleid="chain"].target'),
	);
	await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await page.mouse.down();
	await page.mouse.move(from.x + 30, from.y + 30, { steps: 4 });
	await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
	await page.mouse.up();
	await expectField(page, coverage, region("连线被拒绝的通知", toast(page, "已有出线")), DISPLAY);

	await nodeCard(page, "fetch").getByText("警告").hover();
	await expectField(page, coverage, region("节点卡片的警告", page.getByRole("tooltip")), DISPLAY);

	await page.getByRole("button", { name: /条警告/ }).click();
	await expectField(
		page,
		coverage,
		region("检查器的警告列表", inspector(page).getByRole("listitem").filter({ hasText: "ghost" })),
		TITLE,
	);
	coverage.verify();
});
