import type { Page } from "@playwright/test";
import {
	editHeadDocument,
	renameScenarioInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { annotated, type TestAnnotation } from "./annotation-support";
import {
	createEditorScenario,
	editorDocument,
	inspector,
	nodeCard,
	openEditor,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";
import { expectNoUnsafeText, HOSTILE, writtenOutOn } from "./untrusted-support";
import { saveSecondVersion } from "./versions-support";

// 成员写的名称和正文（#714）：场景的名称和说明、节点的显示名称、子流程的名称、注释框的标题、备注。写入时已经过名字的那张表，
// 库里的旧值（升级之前存下的）照 #699 的做法显示：改变方向的控制字符、零宽字符写成看得见的样子，页面上（文字和属性里）一个都不原样留下。
// 旧值直接写进库里造（接口现在会拒绝）。每个区域打开一次，查整页（`expectNoUnsafeText`）。

const BIDI = "U+202E";
const ZERO_WIDTH = "U+200B";
/** 一个成员写的名字：方向控制字符、零宽字符。 */
const bad = (label: string) => `${label}${HOSTILE.bidi}gpj ${HOSTILE.zeroWidth}隐`;

async function expectWrittenOut(page: Page) {
	const written = await writtenOutOn(page);
	expect(written, `页面上写出来的字符：${written.join(" ")}`).toContain(BIDI);
	expect(written).toContain(ZERO_WIDTH);
}

const ANNOTATIONS: TestAnnotation[] = [
	{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"] },
];

/** 场景里各种名字都换成带有害字符的旧值：节点 fetch 的显示名称和备注、子流程的名称、注释框的标题和备注，场景的名称和说明。 */
async function hostileScenario(cp: Parameters<typeof publishPackage>[0]) {
	await publishPackage(cp);
	const id = await createScenario(cp, "日终数据处理", annotated(ANNOTATIONS, editorDocument));
	await editHeadDocument(cp.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "fetch") {
				node.display_name = bad("取快照");
				node.note = `${bad("第一行")}\n第二行`;
			}
			if (node.id === "sub_entry") node.name = bad("对账");
		}
		const box = doc.annotations?.[0];
		if (box) {
			box.title = bad("取数");
			box.note = bad("框的备注");
		}
	});
	await renameScenarioInDb(cp.database.url, id, bad("日终"), bad("每天收盘后跑"));
	return id;
}

test("场景列表（卡片和表格）、命令面板、复制和归档的弹窗：场景的名称和说明", async ({
	page,
	controlPlane,
}) => {
	await hostileScenario(controlPlane);
	await page.goto("/orchestrations");
	await expect(page.getByRole("article")).toHaveCount(1);
	await expectNoUnsafeText(page, undefined, "场景卡片：");
	await expectWrittenOut(page);

	await page.getByRole("article").getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "复制场景…" }).click();
	const copy = page.getByRole("dialog", { name: "复制场景" });
	await expect(copy).toBeVisible();
	await expectNoUnsafeText(page, copy, "复制场景的弹窗：");
	await page.keyboard.press("Escape");

	await page.getByRole("article").getByRole("button", { name: "更多操作" }).click();
	await page.getByRole("menuitem", { name: "归档…" }).click();
	const archive = page.getByRole("dialog");
	await expect(archive).toContainText("归档「");
	await expectNoUnsafeText(page, archive, "归档的弹窗：");
	await page.keyboard.press("Escape");

	await page.getByRole("button", { name: "表格视图" }).click();
	await expect(page.getByRole("table")).toBeVisible();
	await expectNoUnsafeText(page, undefined, "场景表格：");
	await expectWrittenOut(page);

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog");
	await expect(palette.getByRole("option").first()).toBeVisible();
	await expectNoUnsafeText(page, palette, "命令面板：");
});

test("编辑器和画布：顶栏的场景名、卡片的显示名称和备注、子流程区域、注释框的标题和备注；大纲、检查器、节点菜单里的注释框", async ({
	page,
	controlPlane,
}) => {
	const id = await hostileScenario(controlPlane);
	await openEditor(page, id);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await expectNoUnsafeText(page, undefined, "画布：");
	await expectWrittenOut(page);

	// 卡片上备注的悬停提示。
	await nodeCard(page, "fetch").locator('[data-slot="note-icon"]').hover();
	await expect(page.locator('[data-slot="note-text"]')).toBeVisible();
	await expectNoUnsafeText(page, undefined, "备注的悬停提示：");
	await page.mouse.move(5, 500);

	// 大纲：注释框一组。
	await page.locator("[data-canvas-region]").focus();
	await page.keyboard.press("o");
	await expect(page.getByRole("complementary", { name: "大纲" })).toBeVisible();
	await expectNoUnsafeText(page, undefined, "大纲：");

	// 检查器：注释框（标题、成员），节点（标题、备注）。
	await page.locator("[data-annotation-band]").first().click();
	await expect(inspector(page).getByText("annotation_1")).toBeVisible();
	await expectNoUnsafeText(page, undefined, "注释框的检查器：");
	await nodeCard(page, "fetch").click();
	await expectNoUnsafeText(page, undefined, "节点的检查器：");

	// 节点菜单的「移出注释框 ▸」列出注释框的标题。
	await nodeCard(page, "fetch").click({ button: "right" });
	await page.getByRole("menuitem", { name: /移出注释框/ }).hover();
	await expect(page.getByRole("menuitem", { name: /annotation_1/ })).toBeVisible();
	await expectNoUnsafeText(page, undefined, "节点菜单：");
	await page.keyboard.press("Escape");
});

test("版本历史的页头和对比、保存冲突的弹窗：显示名称、子流程的名称、注释框的标题", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await createEditorScenario(controlPlane);
	clock.advance(5 * 60_000);
	await saveSecondVersion(controlPlane, id, "bob");
	// 第 2 版（最新）里的名字换成旧值：和第 1 版对比时，改了的显示名称、子流程名称都出现在差异里。
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "fetch") node.display_name = bad("取快照");
			if (node.id === "sub_entry") node.name = bad("对账");
		}
		doc.annotations = [{ id: "annotation_1", title: bad("取数"), nodes: ["fetch"] }];
	});
	await renameScenarioInDb(controlPlane.database.url, id, bad("日终"));

	await page.goto(`/orchestrations/${id}/versions`);
	await expect(page.getByRole("heading", { level: 1 })).toContainText("日终");
	await expect(page.locator('[data-node-id="fetch"]').first()).toBeVisible();
	await expectNoUnsafeText(page, undefined, "版本历史：");
	await expectWrittenOut(page);

	// 保存冲突：编辑器里基于第 2 版改了东西，别人又保存了第 3 版（名字是旧值）。第 2 版里没有 sub_ping，最后画出来的是 report。
	await openEditor(page, id, "report");
	await nodeCard(page, "ping").click();
	await inspector(page).getByRole("tab", { name: "执行" }).click();
	await inspector(page).getByRole("switch", { name: "always" }).click();
	await expect(page.getByText("有未保存的修改")).toBeVisible();
	const third = await controlPlane.fetch(`/orchestrations/${id}/head`);
	const head = (await third.json()) as { document: Record<string, unknown> };
	const saved = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ base_version: 2, document: { ...head.document, annotations: [] } }),
	});
	expect(saved.status, await saved.clone().text()).toBe(201);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		doc.annotations = [{ id: "annotation_2", title: bad("汇报"), nodes: ["ping"] }];
	});
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	await expect(dialog).toContainText("annotation_2");
	await expectNoUnsafeText(page, dialog, "保存冲突的弹窗：");
	expect(await writtenOutOn(page, dialog)).toContain(BIDI);
});
