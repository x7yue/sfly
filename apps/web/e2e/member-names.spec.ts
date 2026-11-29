import type { Locator, Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import {
	editHeadDocument,
	renameScenarioInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { annotated, type TestAnnotation } from "./annotation-support";
import { editorDocument, inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";
import { expectNoUnsafeText, HOSTILE, writtenOutOn } from "./untrusted-support";

// 成员写的名称和正文（#714）：场景的名称和说明、节点的显示名称、子流程的名称、注释框的标题、备注、参数说明。写入时已经过名字的那张表，
// 库里的旧值（升级之前存下的，直接写进库里造：接口现在会拒绝）照 #699 的做法显示：改变方向的控制字符、零宽字符写成看得见的样子，
// 页面上（文字和属性里）一个都不原样留下。每个区域先等到具体的名字显示出来、确认它写出来了，再查整个区域（`expectNoUnsafeText`）：
// 名字没有显示出来时，查不到有害字符也不算通过。单行的名字里制表符也写出来；多行的正文（说明、备注）里换行、制表符是排版，不写出来。

const BIDI = "U+202E";
const ZERO_WIDTH = "U+200B";
const ZWJ_LABEL = "U+200D";
const TAB = "U+0009";
const NEWLINE = "U+000A";
const ZWJ = String.fromCodePoint(0x200d);
/** 一个成员写的名字：方向控制字符、零宽字符。 */
const bad = (label: string) => `${label}${HOSTILE.bidi}gpj ${HOSTILE.zeroWidth}隐`;

/** 这个区域里写出来的字符有 `want` 里的每一个、没有 `not` 里的任何一个，区域里没有原样留下的有害字符。 */
async function shows(
	page: Page,
	scope: Locator,
	where: string,
	want: string[] = [BIDI],
	not: string[] = [],
) {
	const written = await writtenOutOn(page, scope);
	for (const label of want)
		expect(written, `${where}写出来的字符：${written.join(" ")}`).toContain(label);
	for (const label of not)
		expect(written, `${where}写出来的字符：${written.join(" ")}`).not.toContain(label);
	await expectNoUnsafeText(page, scope, where);
}

const ANNOTATIONS: TestAnnotation[] = [
	{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"] },
];

/** 编辑器的文档加一个停止子流程节点（检查器里按名称选子流程的下拉）。 */
const withStop = {
	...annotated(ANNOTATIONS, editorDocument),
	nodes: [
		...editorDocument.nodes,
		{ id: "stop", kind: "stop_subflow", subflow: "sub_entry", position: { x: 1200, y: 0 } },
	],
	edges: [...editorDocument.edges, { from: "ping", to: "stop", kind: "chain" }],
};

/**
 * 场景里各种名字都换成带有害字符的旧值：节点 fetch 的显示名称和备注（多行）、子流程的名称、注释框的标题（开头是零宽连接符）和备注，
 * 场景的名称和说明（多行）。
 */
async function hostileScenario(cp: Parameters<typeof publishPackage>[0]) {
	await publishPackage(cp);
	const id = await createScenario(cp, "日终数据处理", withStop);
	await editHeadDocument(cp.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "fetch") {
				node.display_name = bad("取快照");
				node.note = `${bad("备注第一行")}\n第二行\t带制表符`;
			}
			if (node.id === "sub_entry") node.name = bad("对账");
		}
		const box = doc.annotations?.[0];
		if (box) {
			box.title = `${ZWJ}${bad("取数")}`;
			box.note = bad("框的备注");
		}
	});
	await renameScenarioInDb(cp.database.url, id, bad("日终"), `${bad("每天收盘后跑")}\n第二段`);
	return id;
}

test("场景列表（卡片和表格）、复制和归档的弹窗、命令面板：场景的名称和说明（多行的说明不把换行写成异常字符）", async ({
	page,
	controlPlane,
}) => {
	await hostileScenario(controlPlane);
	await page.goto("/orchestrations");
	const card = page.getByRole("article");
	await expect(card.getByRole("heading", { level: 2 })).toContainText("日终");
	await expect(card).toContainText("每天收盘后跑");
	await expect(card).toHaveAttribute("aria-label", /^日终⟨U\+202E⟩gpj ⟨U\+200B⟩隐$/);
	await shows(page, card, "场景卡片：", [BIDI, ZERO_WIDTH], [NEWLINE]);

	await card.getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "复制场景…" }).click();
	const copy = page.getByRole("dialog", { name: "复制场景" });
	await expect(copy).toContainText("复制「日终");
	await shows(page, copy, "复制场景的弹窗：");
	await page.keyboard.press("Escape");

	await card.getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "归档…" }).click();
	const archive = page.getByRole("dialog");
	await expect(archive.getByRole("heading")).toContainText("归档「日终");
	await shows(page, archive.getByRole("heading"), "归档的弹窗标题：");
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "表格视图" }).click();
	const row = page.getByRole("table").getByRole("row").filter({ hasText: "日终" });
	await expect(row).toContainText("每天收盘后跑");
	await shows(page, row, "场景表格：", [BIDI, ZERO_WIDTH], [NEWLINE]);

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog");
	await palette.getByRole("combobox").fill("日终");
	const options = palette.getByRole("option").filter({ hasText: "日终" });
	await expect(options).toHaveCount(2);
	await shows(page, options.first(), "命令面板的场景：");
	await shows(page, options.last(), "命令面板的「运行「…」」：");
});

test("编辑器和画布：顶栏的场景名、卡片的显示名称和备注、子流程区域、注释框的标题（开头的零宽连接符）和备注；大纲、检查器、节点菜单、停止子流程的下拉", async ({
	page,
	controlPlane,
}) => {
	const id = await hostileScenario(controlPlane);
	await openEditor(page, id);
	await shows(page, page.getByRole("heading", { level: 1 }), "顶栏的场景名：");
	await expect(page.locator("[data-canvas-region]")).toHaveAttribute(
		"aria-label",
		/编排画布：日终⟨U\+202E⟩/,
	);
	const fetch = nodeCard(page, "fetch");
	await expect(fetch).toContainText("取快照");
	await shows(page, fetch, "节点卡片：");
	const band = page.locator("[data-annotation-band]").first();
	await expect(band).toContainText("取数");
	await shows(page, band, "注释框的标题：", [ZWJ_LABEL, BIDI]);
	await expect(band).toHaveAttribute("aria-label", /^选中注释框 ⟨U\+200D⟩取数⟨U\+202E⟩/);
	const note = page.locator("[data-annotation-note]").first();
	await expect(note).toContainText("框的备注");
	await shows(page, note, "注释框的备注：");
	const region = page.getByRole("region", { name: /^子流程 对账⟨U\+202E⟩/ });
	await expect(region).toContainText("对账");
	await shows(page, region, "子流程区域：");

	// 卡片上备注的悬停提示：多行的正文，换行和制表符是排版。
	await fetch.locator('[data-slot="note-icon"]').hover();
	const tip = page.locator('[data-slot="note-text"]');
	await expect(tip).toContainText("备注第一行");
	await shows(page, tip, "备注的悬停提示：", [BIDI], [NEWLINE, TAB]);
	await page.mouse.move(5, 500);

	// 大纲：注释框一组。
	await page.locator("[data-canvas-region]").focus();
	await page.keyboard.press("o");
	const group = page.getByRole("complementary", { name: "大纲" }).getByRole("region", {
		name: /^注释框 ⟨U\+200D⟩取数/,
	});
	await expect(group).toContainText("取数");
	await shows(page, group, "大纲里的注释框：", [ZWJ_LABEL, BIDI]);

	// 检查器：注释框（标题、成员），节点（标题）。
	await band.click();
	await expect(inspector(page).getByRole("heading", { level: 2 })).toContainText("取数");
	await shows(page, inspector(page).getByRole("heading", { level: 2 }), "注释框检查器的标题：", [
		ZWJ_LABEL,
		BIDI,
	]);
	const member = inspector(page).getByRole("listitem").filter({ hasText: "取快照" });
	await shows(page, member, "注释框检查器的成员：");
	await expect(member.getByRole("button", { name: /^前往 取快照⟨U\+202E⟩/ })).toBeVisible();
	await fetch.click();
	await expect(inspector(page).getByRole("heading", { level: 2 })).toContainText("取快照");
	await shows(page, inspector(page).getByRole("heading", { level: 2 }), "节点检查器的标题：");

	// 停止子流程节点：按名称选子流程的下拉（`<option>` 是纯文字，写成 ⟨U+202E⟩）。
	await nodeCard(page, "stop").click();
	const option = inspector(page).locator("option", { hasText: "对账" });
	await expect(option).toHaveText(/^对账⟨U\+202E⟩gpj ⟨U\+200B⟩隐$/);
	await expectNoUnsafeText(page, inspector(page), "停止子流程节点的检查器：");

	// 节点菜单的「移出注释框 ▸」列出注释框的标题。
	await fetch.click({ button: "right" });
	await page.getByRole("menuitem", { name: /移出注释框/ }).hover();
	const item = page.getByRole("menuitem", { name: /annotation_1/ });
	await expect(item).toContainText("取数");
	await shows(page, item, "节点菜单里的注释框：", [ZWJ_LABEL, BIDI]);
});

test("版本历史的页头和对比、保存冲突的弹窗：差异行里改前、改后的值逐一写出来（单行的名字写出制表符，多行的备注不写换行）", async ({
	page,
	controlPlane,
	clock,
}) => {
	await publishPackage(controlPlane);
	const first = {
		...editorDocument,
		nodes: editorDocument.nodes.map((n) =>
			n.id === "fetch" ? { ...n, display_name: "旧名", note: "旧一\n旧二" } : n,
		),
	};
	const id = await createScenario(controlPlane, "日终数据处理", first);
	// 第 1 版里的显示名称是旧值，中间有制表符（单行的名字里不该有）。
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		const fetch = doc.nodes.find((n) => n.id === "fetch");
		if (fetch) fetch.display_name = `旧\t名${HOSTILE.bidi}`;
	});
	clock.advance(5 * 60_000);
	const second = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({
			base_version: 1,
			document: {
				...editorDocument,
				nodes: editorDocument.nodes.map((n) =>
					n.id === "fetch" ? { ...n, display_name: "新名", note: "新一\n新二" } : n,
				),
			},
		}),
	});
	expect(second.status, await second.clone().text()).toBe(201);
	// 第 2 版（最新）里的名字和说明换成旧值。
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "fetch") {
				node.display_name = bad("取快照");
				node.note = `${bad("新一")}\n新二`;
			}
			if (node.id === "entry") {
				const params = node.params as { name: string; description?: string }[];
				params[0] = { ...params[0], description: bad("业务日期") } as never;
			}
		}
		doc.annotations = [{ id: "annotation_1", title: bad("取数"), nodes: ["fetch"] }];
	});
	await renameScenarioInDb(controlPlane.database.url, id, bad("日终"));

	await page.goto(`/orchestrations/${id}/versions`);
	await expect(page.getByRole("heading", { level: 1 })).toContainText("日终");
	await shows(page, page.getByRole("heading", { level: 1 }), "版本历史的页头：");
	const nodes = page.getByRole("region", { name: "节点", exact: true });
	const rowOf = (scope: Locator, label: string) =>
		scope.getByText(label, { exact: true }).locator("xpath=..");
	const nameRow = rowOf(nodes, "显示名称");
	await expect(nameRow.locator("del")).toContainText("旧");
	await shows(page, nameRow.locator("del"), "显示名称改前的值：", [TAB, BIDI]);
	await expect(nameRow.locator("ins")).toContainText("取快照");
	await shows(page, nameRow.locator("ins"), "显示名称改后的值：", [BIDI, ZERO_WIDTH]);
	const noteRow = rowOf(nodes, "备注");
	await expect(noteRow.locator("del")).toContainText("旧一");
	await shows(page, noteRow.locator("del"), "备注改前的值：", [], [NEWLINE]);
	await shows(page, noteRow.locator("ins"), "备注改后的值：", [BIDI], [NEWLINE]);
	const descriptionRow = rowOf(nodes, "参数 biz_date 的说明");
	await expect(descriptionRow.locator("ins")).toContainText("业务日期");
	await shows(page, descriptionRow.locator("ins"), "参数说明改后的值：");
	const boxes = page.getByRole("region", { name: "注释框", exact: true });
	await expect(boxes.locator("ins")).toContainText("取数");
	await shows(page, boxes.locator("ins"), "新增的注释框：");

	// 保存冲突：编辑器里基于第 2 版改了东西，别人又保存了第 3 版（多了一个注释框，标题是旧值）。
	await openEditor(page, id, "sub_ping");
	await nodeCard(page, "ping").click();
	await inspector(page).getByRole("tab", { name: "执行" }).click();
	await inspector(page).getByRole("switch", { name: "always" }).click();
	await expect(page.getByText("有未保存的修改")).toBeVisible();
	const head = (await (await controlPlane.fetch(`/orchestrations/${id}/head`)).json()) as {
		document: Record<string, unknown>;
	};
	const third = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ base_version: 2, document: { ...head.document, annotations: [] } }),
	});
	expect(third.status, await third.clone().text()).toBe(201);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		doc.annotations = [{ id: "annotation_2", title: bad("汇报"), nodes: ["ping"] }];
	});
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	const added = dialog.getByRole("region", { name: "注释框", exact: true }).locator("ins");
	await expect(added).toContainText("汇报");
	await shows(page, added, "保存冲突里新增的注释框：");
	await expectNoUnsafeText(page, dialog, "保存冲突的弹窗：");
});
