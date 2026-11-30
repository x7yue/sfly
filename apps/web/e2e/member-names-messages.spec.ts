import type { Locator, Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import {
	editHeadDocument,
	renameFeishuBotInDb,
	renamePresetInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { editorDocument, inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { Coverage, expectField, expectFieldAttribute, memberField } from "./member-fields";
import { createRunPreset } from "./run-presets-support";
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

test("运行通知：机器人已删除时，运行通知弹窗里的告警和运行抽屉里的「未发送」写的机器人名称", async ({
	page,
	controlPlane,
	connectAgent,
	feishu,
}) => {
	const BOT = memberField("feishu_bot.name", "已删除的机器人", "旧群");
	const coverage = new Coverage([
		[BOT, "运行通知弹窗的告警"],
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
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await agent.fail(await agent.nextAssign(), "boom");
	const line = drawer.getByRole("region", { name: "运行摘要" }).getByRole("group", {
		name: "运行通知",
	});
	await expect(line).toContainText("未发送");
	await expectField(page, coverage, region("运行抽屉的运行通知", line), BOT);
	coverage.verify();
});

test("密钥的引用：触发表单里 secret 参数的占位提示、检查器里取消 secret 的确认、子流程参数的读屏名称和占位提示", async ({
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

	// dispatch → ping 的起点拖到已有出线的 fetch 上：「节点 显示名称（fetch） 已有出线，链不能分叉」。
	const anchor = await box(
		page.locator(
			'.react-flow__edge[data-id="chain:dispatch->ping"] .react-flow__edgeupdater-source',
		),
	);
	const to = await box(
		nodeCard(page, "fetch").locator('.react-flow__handle[data-handleid="chain"].source'),
	);
	await page.mouse.move(anchor.x + anchor.width / 2, anchor.y + anchor.height / 2);
	await page.mouse.down();
	await page.mouse.move(anchor.x + 30, anchor.y + 30, { steps: 4 });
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
