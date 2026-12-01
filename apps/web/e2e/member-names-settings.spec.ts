import type { Locator, Page } from "@playwright/test";
import {
	editHeadDocument,
	renameFeishuBotInDb,
	renamePresetInDb,
	renameProjectInDb,
	renameScenarioInDb,
	renameSecretInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { editorDocument, inspector, nodeCard, openEditor } from "./editor-support";
import { test } from "./fixtures";
import { Coverage, expectField, expectFieldAttribute, memberField } from "./member-fields";
import { PARAM_SCENARIO } from "./run-drawer-scenario";
import { createRunPreset, setProjectSecret } from "./run-presets-support";
import { createFeishuBot, createScenario, publishPackage } from "./support";

// 成员写的名称（#714 第 3 部分）在飞书机器人、项目密钥、项目、令牌的页面和各处的回执（通知）里：库里的旧值（直接写进库里造：
// 接口现在会拒绝）照 #699 的做法显示。每个字段的值各不相同，带开头的零宽连接符、制表符、零宽空格；每个区域经 `expectField`
// 先定位到这个字段的可见转写，再查有没有原样留下的有害字符；用例末尾核对「字段 × 区域」每格都断言过。

const region = (name: string, locator: Locator) => ({ name, locator });
const toast = (page: Page, text: string) =>
	page.locator("[data-sonner-toast]").filter({ hasText: text });

/** alerts 的节点类型：alert 的 bot 是「飞书机器人」类型的输入。 */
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

test("飞书机器人：列表、删除的对话框和回执、删除前列出的引用（场景名、节点 ID）、检查器里的下拉", async ({
	page,
	controlPlane,
	feishu,
}) => {
	const BOT = memberField("feishu_bot.name", "机器人名称", "旧群");
	const SCENARIO = memberField("scenario.name", "引用机器人的场景", "告警场景");
	const NODE = memberField("node.id", "引用机器人的节点", "告警节点");
	const coverage = new Coverage([
		[BOT, "列表的名称"],
		[BOT, "检查器的机器人下拉"],
		[SCENARIO, "删除前列出的引用"],
		[NODE, "删除前列出的引用"],
		[BOT, "删除的对话框标题"],
		[BOT, "删除的回执"],
	]);
	await createFeishuBot(controlPlane, "ops", feishu.webhookUrl("ops-token"));
	await createFeishuBot(controlPlane, "old", feishu.webhookUrl("old-token"));
	await renameFeishuBotInDb(
		controlPlane,
		"default",
		"old",
		BOT.value,
		feishu.webhookUrl("old-token"),
	);
	await publishPackage(controlPlane, { name: "alerts", version: "1.0.0", nodes: alertNodes });
	const alert = (id: string) => ({
		id,
		kind: "package",
		package: "alerts",
		node: "alert",
		position: { x: 300, y: 0 },
		inputs: { bot: "ops" },
	});
	const id = await createScenario(controlPlane, "告警", {
		default_agent: "runner",
		nodes: [
			{ id: "entry", kind: "entry", position: { x: 0, y: 0 }, params: [] },
			alert("start"),
			{ ...alert("end"), position: { x: 600, y: 0 } },
		],
		edges: [
			{ from: "entry", to: "start", kind: "chain" },
			{ from: "start", to: "end", kind: "chain" },
		],
		packages: { alerts: "1.0.0" },
	});
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) if (node.id === "end") node.id = NODE.value;
		const edges = (doc as unknown as { edges: { from: string; to: string }[] }).edges;
		for (const edge of edges) if (edge.to === "end") edge.to = NODE.value;
	});
	await renameScenarioInDb(controlPlane.database.url, id, SCENARIO.value);

	await openEditor(page, id, "start");
	await nodeCard(page, "start").click();
	await expectField(
		page,
		coverage,
		region("检查器的机器人下拉", inspector(page).getByRole("combobox", { name: "bot" })),
		BOT,
	);

	await page.goto("/feishu-bots");
	const rows = page.getByRole("table", { name: "飞书机器人列表" }).getByRole("row");
	const old = rows.filter({ hasText: "旧群" });
	await expectField(page, coverage, region("列表的名称", old.getByRole("cell").first()), BOT);

	await rows.filter({ hasText: "ops" }).getByRole("button", { name: "删除" }).click();
	const used = page.getByRole("dialog").getByRole("list", { name: "引用这个机器人的场景" });
	await expectField(page, coverage, region("删除前列出的引用", used), SCENARIO);
	await expectField(page, coverage, region("删除前列出的引用", used), NODE);
	await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();

	await old.getByRole("button", { name: "删除" }).click();
	const dialog = page.getByRole("dialog");
	await expectField(page, coverage, region("删除的对话框标题", dialog.getByRole("heading")), BOT);
	await dialog.getByRole("button", { name: "删除", exact: true }).click();
	await expectField(page, coverage, region("删除的回执", toast(page, "已删除飞书机器人")), BOT);
	coverage.verify();
});

test("项目密钥：列表的名字和最后设置的人、被引用的地方（场景、预设）、删除对话框里的引用、删除被拒绝的原因、删除的对话框和回执", async ({
	page,
	controlPlane,
}) => {
	const SECRET = memberField("secret.name", "密钥名字", "旧密钥");
	const EDITOR = memberField("account.name", "最后设置的人", "旧设置人");
	const SCENARIO = memberField("scenario.name", "引用密钥的场景", "巡检场景");
	const PRESET = memberField("preset.name", "引用密钥的预设", "生产预设");
	const coverage = new Coverage([
		[SECRET, "列表的名字"],
		[EDITOR, "列表的最后设置的人"],
		[SCENARIO, "被引用的地方"],
		[PRESET, "被引用的地方"],
		[SCENARIO, "删除对话框里的引用"],
		[PRESET, "删除对话框里的引用"],
		[SCENARIO, "删除被拒绝的原因"],
		[PRESET, "删除被拒绝的原因"],
		[SECRET, "删除的对话框标题"],
		[SECRET, "删除的回执"],
	]);
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", "fake-ref-token-1a2b3c");
	await setProjectSecret(controlPlane, "old", "fake-ref-old-1a2b3c");
	await renameSecretInDb(controlPlane.database.url, "default", "old", SECRET.value, EDITOR.value);
	const id = await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	const preset = await createRunPreset(controlPlane, id, {
		name: "生产环境",
		params: [{ name: "api_token", secret_ref: "prod-token" }],
	});
	await renamePresetInDb(controlPlane.database.url, preset, PRESET.value);
	await renameScenarioInDb(controlPlane.database.url, id, SCENARIO.value);

	await page.goto("/projects/default/secrets");
	const rows = page.getByRole("table", { name: "项目密钥列表" }).getByRole("row");
	const old = rows.filter({ hasText: "旧密钥" });
	await expectField(page, coverage, region("列表的名字", old.getByRole("cell").first()), SECRET);
	await expectField(
		page,
		coverage,
		region("列表的最后设置的人", old.getByRole("cell").nth(3)),
		EDITOR,
	);
	const uses = page.locator('[data-secret="prod-token"] [data-secret-use]');
	await expectField(page, coverage, region("被引用的地方", uses), SCENARIO);
	await expectField(page, coverage, region("被引用的地方", uses), PRESET);

	// 还被引用：对话框里列出引用，不给「删除」（#1078）。
	await page.locator('[data-secret="prod-token"]').getByRole("button", { name: "删除" }).click();
	const inUse = page.getByRole("dialog");
	const listed = region("删除对话框里的引用", inUse.getByRole("note"));
	await expectField(page, coverage, listed, SCENARIO);
	await expectField(page, coverage, listed, PRESET);
	await inUse.getByRole("button", { name: "知道了" }).click();

	// 列表是在引用加上之前读的（页面上它还没有引用）：删除被拒绝（409 `secret_in_use`）。控制面的句子里拼着场景名、预设名，
	// 控制台按 details 逐条列出，不整句显示。
	await page.route("**/api/projects/default/secrets", async (route) => {
		const body = await (await route.fetch()).json();
		for (const secret of body.secrets) secret.used_by = [];
		await route.fulfill({ json: body });
	});
	await page.reload();
	await page.locator('[data-secret="prod-token"]').getByRole("button", { name: "删除" }).click();
	const refused = page.getByRole("dialog");
	await refused.getByRole("button", { name: "删除", exact: true }).click();
	const reason = region("删除被拒绝的原因", refused.getByRole("alert"));
	await expectField(page, coverage, reason, SCENARIO);
	await expectField(page, coverage, reason, PRESET);
	await refused.getByRole("button", { name: "取消" }).click();
	await page.unroute("**/api/projects/default/secrets");
	await page.reload();

	await old.getByRole("button", { name: "删除" }).click();
	const dialog = page.getByRole("dialog");
	await expectField(
		page,
		coverage,
		region("删除的对话框标题", dialog.getByRole("heading")),
		SECRET,
	);
	await dialog.getByRole("button", { name: "删除", exact: true }).click();
	await expectField(page, coverage, region("删除的回执", toast(page, "已删除密钥")), SECRET);
	coverage.verify();
});

test("项目：顶栏的项目切换（按钮、读屏名称、菜单）、项目设置页的标题、进不了项目的页面（标题里地址上的标识、能进的项目）、令牌的限定项目", async ({
	page,
	controlPlane,
}) => {
	const PROJECT = memberField("project.display_name", "项目显示名称", "乙项目");
	const MISSING = memberField("project.id", "地址里的项目标识", "无此项目");
	const coverage = new Coverage([
		[PROJECT, "项目切换的按钮"],
		[PROJECT, "项目切换的读屏名称"],
		[PROJECT, "项目切换的菜单"],
		[PROJECT, "项目设置页的标题"],
		[MISSING, "进不了项目的标题"],
		[PROJECT, "进不了项目时能进的项目"],
		[PROJECT, "令牌的限定项目"],
	]);
	await controlPlane.users.joinProject("tester", "beta", "project_admin");
	await renameProjectInDb(controlPlane.database.url, "beta", PROJECT.value);

	await page.goto("/p/beta/orchestrations");
	const switcher = page.getByRole("button", { name: /切换项目/ });
	await expectField(page, coverage, region("项目切换的按钮", switcher), PROJECT);
	await expectFieldAttribute(
		coverage,
		region("项目切换的读屏名称", switcher),
		"aria-label",
		PROJECT,
	);
	await switcher.click();
	await expectField(
		page,
		coverage,
		region("项目切换的菜单", page.getByRole("menuitemradio").filter({ hasText: "乙项目" })),
		PROJECT,
	);
	await page.keyboard.press("Escape");

	await page.goto("/p/beta/settings");
	await expectField(
		page,
		coverage,
		region(
			"项目设置页的标题",
			page.getByRole("heading", { level: 1, name: "项目设置" }).locator("xpath=.."),
		),
		PROJECT,
	);

	await page.goto(`/p/${encodeURIComponent(MISSING.value)}/orchestrations`);
	const empty = page.getByRole("region").filter({ hasText: "进不了项目" });
	await expectField(
		page,
		coverage,
		region("进不了项目的标题", empty.getByRole("heading")),
		MISSING,
	);
	await expectField(
		page,
		coverage,
		region("进不了项目时能进的项目", empty.getByRole("list")),
		PROJECT,
	);

	await page.goto("/account/tokens");
	await page.getByRole("button", { name: "签发令牌" }).click();
	await expectField(
		page,
		coverage,
		region("令牌的限定项目", page.getByRole("dialog").getByLabel("限定项目")),
		PROJECT,
	);
	coverage.verify();
});

test("回执：归档场景、删除节点的通知里的场景名和节点的显示名称", async ({ page, controlPlane }) => {
	const SCENARIO = memberField("scenario.name", "归档的场景", "旧场景");
	const DISPLAY = memberField("node.display_name", "删除的节点", "取数");
	const coverage = new Coverage([
		[DISPLAY, "删除节点的回执"],
		[SCENARIO, "归档的回执"],
	]);
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) if (node.id === "fetch") node.display_name = DISPLAY.value;
	});
	await renameScenarioInDb(controlPlane.database.url, id, SCENARIO.value);

	await openEditor(page, id, "fetch");
	await nodeCard(page, "fetch").click();
	await page.keyboard.press("Delete");
	await expectField(page, coverage, region("删除节点的回执", toast(page, "已删除节点")), DISPLAY);

	await page.goto("/orchestrations");
	await page.getByRole("article").getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "归档…" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "归档", exact: true }).click();
	await expectField(page, coverage, region("归档的回执", toast(page, "已归档")), SCENARIO);
	coverage.verify();
});
