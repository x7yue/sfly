import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import {
	editHeadDocument,
	renameScenarioInDb,
} from "../../server/test/support/legacy-artifacts.js";
import {
	editorDocument,
	inspector,
	nodeCard,
	openEditor,
	revealNodes,
	zoomPastLod,
} from "./editor-support";
import { expect, test } from "./fixtures";
import {
	Coverage,
	expectDiffRow,
	expectField,
	expectFieldAttribute,
	type Field,
	memberField,
} from "./member-fields";
import { createScenario, publishPackage } from "./support";

// 成员写的名称和正文（#714）在编辑器、版本历史、场景列表里：场景的名称和说明、节点的显示名称和备注、子流程的名称、
// 注释框的标题和备注、参数说明。库里的旧值（直接写进库里造：接口现在会拒绝）照 #699 的做法显示。每个字段的值各不相同，
// 都带三类字符各一个（开头的零宽连接符、制表符或换行、零宽空格）；每个区域经 `expectField` 先定位到这个字段的可见转写，再查有没有
// 原样留下的有害字符；用例末尾核对「字段 × 区域」每格都断言过。

const SCENARIO = memberField("scenario.name", "场景名称", "场景名");
const DESCRIPTION = memberField("scenario.description", "场景说明", "场景说明");
const DISPLAY = memberField("node.display_name", "显示名称", "显示名");
const NODE_NOTE = memberField("node.note", "节点备注", "节点备注");
const SUBFLOW = memberField("subflow.name", "子流程名称", "子流程名");
const TITLE = memberField("annotation.title", "注释框标题", "框标题");
const BOX_NOTE = memberField("annotation.note", "注释框备注", "框备注");

/** 编辑器的文档加一个注释框和一个停止子流程节点（检查器里按名称选子流程的下拉）。 */
const withStop = {
	...editorDocument,
	nodes: [
		...editorDocument.nodes,
		{ id: "stop", kind: "stop_subflow", subflow: "sub_entry", position: { x: 1200, y: 0 } },
	],
	edges: [...editorDocument.edges, { from: "ping", to: "stop", kind: "chain" }],
	annotations: [{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"] }],
};

/** 场景里各种名字都换成旧值。 */
async function hostileScenario(cp: Parameters<typeof publishPackage>[0]) {
	await publishPackage(cp);
	const id = await createScenario(cp, "日终数据处理", withStop);
	await editHeadDocument(cp.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "fetch") {
				node.display_name = DISPLAY.value;
				node.note = NODE_NOTE.value;
			}
			if (node.id === "sub_entry") node.name = SUBFLOW.value;
		}
		const box = doc.annotations?.[0];
		if (box) {
			box.title = TITLE.value;
			box.note = BOX_NOTE.value;
		}
	});
	await renameScenarioInDb(cp.database.url, id, SCENARIO.value, DESCRIPTION.value);
	return id;
}

const region = (name: string, locator: ReturnType<Page["locator"]>) => ({ name, locator });

test("场景列表（卡片和表格）、复制和归档的弹窗、命令面板：场景的名称和说明", async ({
	page,
	controlPlane,
}) => {
	const coverage = new Coverage([
		[SCENARIO, "卡片的标题"],
		[SCENARIO, "卡片的读屏名称"],
		[DESCRIPTION, "卡片的说明"],
		[SCENARIO, "复制场景的弹窗"],
		[SCENARIO, "归档的弹窗标题"],
		[SCENARIO, "表格的名称"],
		[DESCRIPTION, "表格的说明"],
		[SCENARIO, "命令面板的场景"],
		[SCENARIO, "命令面板的运行"],
	]);
	await hostileScenario(controlPlane);
	await page.goto("/orchestrations");
	const card = page.getByRole("article");
	await expectField(
		page,
		coverage,
		region("卡片的标题", card.getByRole("heading", { level: 2 })),
		SCENARIO,
	);
	await expectFieldAttribute(coverage, region("卡片的读屏名称", card), "aria-label", SCENARIO);
	await expectField(
		page,
		coverage,
		region("卡片的说明", card.locator("p", { hasText: "场景说明" })),
		DESCRIPTION,
	);

	await card.getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "复制场景…" }).click();
	await expectField(
		page,
		coverage,
		region("复制场景的弹窗", page.getByRole("dialog", { name: "复制场景" })),
		SCENARIO,
	);
	await page.keyboard.press("Escape");

	await card.getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "归档…" }).click();
	await expectField(
		page,
		coverage,
		region("归档的弹窗标题", page.getByRole("dialog").getByRole("heading")),
		SCENARIO,
	);
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "表格视图" }).click();
	const row = page.getByRole("table").getByRole("row").nth(1);
	await expectField(page, coverage, region("表格的名称", row.getByRole("link")), SCENARIO);
	await expectField(page, coverage, region("表格的说明", row), DESCRIPTION, { fold: true });

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog");
	await palette.getByRole("combobox").fill("场景名");
	const options = palette.getByRole("option");
	await expect(options).toHaveCount(2);
	await expectField(page, coverage, region("命令面板的场景", options.first()), SCENARIO);
	await expectField(page, coverage, region("命令面板的运行", options.last()), SCENARIO);
	coverage.verify();
});

test("编辑器和画布：顶栏、卡片、子流程区域、注释框和它的备注、备注的悬停提示、大纲、检查器、节点菜单、停止子流程的下拉", async ({
	page,
	controlPlane,
}) => {
	const coverage = new Coverage([
		[SCENARIO, "顶栏的场景名"],
		[SCENARIO, "画布的读屏名称"],
		[DISPLAY, "节点卡片"],
		[TITLE, "注释框的标题"],
		[TITLE, "注释框的读屏名称"],
		[BOX_NOTE, "注释框的备注"],
		[SUBFLOW, "子流程区域"],
		[NODE_NOTE, "备注的悬停提示"],
		[TITLE, "大纲里的注释框"],
		[TITLE, "注释框检查器的标题"],
		[DISPLAY, "注释框检查器的成员"],
		[SUBFLOW, "停止子流程的下拉"],
		[TITLE, "节点菜单里的注释框"],
	]);
	const id = await hostileScenario(controlPlane);
	await openEditor(page, id);
	await zoomPastLod(page);
	await expectField(
		page,
		coverage,
		region("顶栏的场景名", page.getByRole("heading", { level: 1 })),
		SCENARIO,
	);
	const canvas = page.locator("[data-canvas-region]");
	await expect(canvas).toHaveAttribute("aria-label", /^编排画布：/);
	await expectFieldAttribute(coverage, region("画布的读屏名称", canvas), "aria-label", SCENARIO);
	await expectField(page, coverage, region("节点卡片", nodeCard(page, "fetch")), DISPLAY);
	const band = page.locator("[data-annotation-band]").first();
	await expectField(page, coverage, region("注释框的标题", band), TITLE);
	await expectFieldAttribute(coverage, region("注释框的读屏名称", band), "aria-label", TITLE);
	await expectField(
		page,
		coverage,
		region("注释框的备注", page.locator("[data-annotation-note]").first()),
		BOX_NOTE,
	);
	await expectField(
		page,
		coverage,
		region(
			"子流程区域",
			page.getByRole("region", { name: /^子流程 / }).filter({ has: page.locator("button") }),
		),
		SUBFLOW,
	);

	await revealNodes(page, [nodeCard(page, "fetch")]);
	await nodeCard(page, "fetch").locator('[data-slot="note-icon"]').hover();
	await expectField(
		page,
		coverage,
		region("备注的悬停提示", page.locator('[data-slot="note-text"]')),
		NODE_NOTE,
	);
	await page.mouse.move(5, 500);

	await canvas.focus();
	await page.keyboard.press("o");
	const outline = page.getByRole("complementary", { name: "大纲" });
	await expectField(
		page,
		coverage,
		region("大纲里的注释框", outline.getByRole("region", { name: /^注释框 / })),
		TITLE,
	);

	await band.click();
	await expectField(
		page,
		coverage,
		region("注释框检查器的标题", inspector(page).getByRole("heading", { level: 2 })),
		TITLE,
	);
	await expectField(
		page,
		coverage,
		region("注释框检查器的成员", inspector(page).getByRole("listitem").first()),
		DISPLAY,
	);
	// 节点检查器的标题写节点类型，不写显示名称（显示名称只在输入框里，#820）。

	await revealNodes(page, [nodeCard(page, "stop")]);
	await nodeCard(page, "stop").click();
	const option = inspector(page).locator("option").nth(1);
	await expect(option).toHaveText(/^⟨U\+200D⟩子流程名/);
	await expectField(page, coverage, region("停止子流程的下拉", option), SUBFLOW);

	await revealNodes(page, [nodeCard(page, "fetch")]);
	await nodeCard(page, "fetch").click({ button: "right" });
	await page.getByRole("menuitem", { name: /移出注释框/ }).hover();
	await expectField(
		page,
		coverage,
		region("节点菜单里的注释框", page.getByRole("menuitem", { name: /annotation_1/ })),
		TITLE,
	);
	coverage.verify();
});

test("版本历史的页头和对比、保存冲突的弹窗：差异行的改前、改后的值各自定位（显示名称、备注、参数说明、注释框的标题、新增参数的默认值）", async ({
	page,
	controlPlane,
	clock,
}) => {
	const OLD_DISPLAY = memberField("node.display_name", "旧显示名称", "旧显示名");
	const OLD_NOTE = memberField("node.note", "旧节点备注", "旧节点备注");
	const OLD_PARAM = memberField("param.description", "旧参数说明", "旧参数说明", { oneLine: true });
	const PARAM = memberField("param.description", "参数说明", "参数说明", { oneLine: true });
	const OLD_TITLE = memberField("annotation.title", "旧注释框标题", "旧框标题");
	const LATEST_TITLE = memberField("annotation.title", "最新注释框标题", "最新框标题");
	// 第 2 版新增的字符串参数的默认值：写成 JSON（带引号），开头的零宽连接符在值自己的边界上判断。
	const DEFAULT = memberField("param.value", "新参数的默认值", "默认值");
	const coverage = new Coverage([
		[SCENARIO, "版本历史的页头"],
		[OLD_DISPLAY, "节点的显示名称（改前）"],
		[DISPLAY, "节点的显示名称（改后）"],
		[OLD_NOTE, "节点的备注（改前）"],
		[NODE_NOTE, "节点的备注（改后）"],
		[OLD_PARAM, "节点的参数 biz_date 的说明（改前）"],
		[PARAM, "节点的参数 biz_date 的说明（改后）"],
		[OLD_TITLE, "注释框的标题（改前）"],
		[TITLE, "注释框的标题（改后）"],
		[DEFAULT, "新增的参数 extra 的默认值"],
		[TITLE, "保存冲突的注释框的标题（改前）"],
		[LATEST_TITLE, "保存冲突的注释框的标题（改后）"],
	]);
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "日终数据处理", {
		...editorDocument,
		annotations: [{ id: "annotation_1", title: "取数", nodes: ["fetch"] }],
	});
	const write = (display: Field, note: Field, param: Field, title: Field) =>
		editHeadDocument(controlPlane.database.url, id, (doc) => {
			for (const node of doc.nodes) {
				if (node.id === "fetch") {
					node.display_name = display.value;
					node.note = note.value;
				}
				if (node.id === "entry") {
					const params = node.params as { name: string; description?: string }[];
					params[0] = { ...(params[0] as { name: string }), description: param.value };
				}
			}
			const box = doc.annotations?.[0];
			if (box) box.title = title.value;
		});
	await write(OLD_DISPLAY, OLD_NOTE, OLD_PARAM, OLD_TITLE);
	clock.advance(5 * 60_000);
	const head = async () =>
		(
			(await (await controlPlane.fetch(`/orchestrations/${id}/head`)).json()) as {
				document: { nodes: { id: string }[] };
			}
		).document;
	// 第 2 版：只改了 ping 的输入（名字和第 1 版一样，接口照常保存），再在库里把名字换成另一组旧值。
	const v1 = await head();
	const second = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({
			base_version: 1,
			document: {
				...v1,
				nodes: v1.nodes.map((n) => (n.id === "ping" ? { ...n, inputs: { host: "b" } } : n)),
			},
		}),
	});
	expect(second.status, await second.clone().text()).toBe(201);
	await write(DISPLAY, NODE_NOTE, PARAM, TITLE);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		const entry = doc.nodes.find((n) => n.id === "entry");
		if (entry)
			(entry.params as unknown[]).push({ name: "extra", type: "string", default: DEFAULT.value });
	});
	await renameScenarioInDb(controlPlane.database.url, id, SCENARIO.value);

	await page.goto(`/orchestrations/${id}/versions`);
	// 页头标题固定「版本历史」，场景名在标题旁的副题里。
	const header = page.getByRole("heading", { level: 1, name: "版本历史" });
	await expect(header).toBeVisible();
	await expectField(
		page,
		coverage,
		region("版本历史的页头", header.locator("xpath=following-sibling::span[1]")),
		SCENARIO,
	);
	// 04-G 的字段级 diff：每一行是「节点名 · 字段名」，旧值在 del、新值在 ins。
	const rows = page.getByRole("region", { name: "差异" }).getByRole("list", { name: "字段差异" });
	const nodes = region("节点", rows);
	await expectDiffRow(page, coverage, nodes, "显示名称", { before: OLD_DISPLAY, after: DISPLAY });
	await expectDiffRow(page, coverage, nodes, "备注", { before: OLD_NOTE, after: NODE_NOTE });
	// 参数的说明在字段表里是多行的正文，版本对比按单行的值显示它（换行也写出来），这里按页面现在的写法断言。
	await expectDiffRow(
		page,
		coverage,
		nodes,
		"参数 biz_date 的说明",
		{ before: OLD_PARAM, after: PARAM },
		{ line: true },
	);
	await expectField(
		page,
		coverage,
		region(
			"新增的参数 extra 的默认值",
			rows
				.locator("li")
				.filter({ has: page.getByText(/ · 参数 extra$/) })
				.locator("ins"),
		),
		DEFAULT,
	);
	const boxes = region("注释框", rows);
	await expectDiffRow(page, coverage, boxes, "标题", { before: OLD_TITLE, after: TITLE });

	// 保存冲突：编辑器里基于第 2 版改了 ping 的 always，别人又保存了第 3 版（库里把注释框的标题换成另一个旧值）。
	// 弹窗里是「你的本地修改 → 最新版本」：注释框标题的改前是本地（第 2 版）的，改后是第 3 版的。
	await openEditor(page, id, "sub_ping");
	await nodeCard(page, "ping").click();
	await inspector(page).getByRole("tab", { name: "执行" }).click();
	await inspector(page).getByRole("switch", { name: "always" }).click();
	await expect(page.getByText("有未保存的修改")).toBeVisible();
	const v2 = await head();
	const third = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ base_version: 2, document: v2 }),
	});
	expect(third.status, await third.clone().text()).toBe(201);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		const box = doc.annotations?.[0];
		if (box) box.title = LATEST_TITLE.value;
	});
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	await expectDiffRow(
		page,
		coverage,
		region("保存冲突的注释框", dialog.getByRole("region", { name: "注释框", exact: true })),
		"标题",
		{ before: TITLE, after: LATEST_TITLE },
	);
	coverage.verify();
});
