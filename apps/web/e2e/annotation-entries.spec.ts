import type { Page } from "@playwright/test";
import {
	annotated,
	annotationBand,
	annotationFrame,
	annotationTitleBox,
	deleteAnnotationButton,
	memberList,
	savedAnnotations,
	selectionToolbar,
	type TestAnnotation,
} from "./annotation-support";
import {
	afterKeys,
	dock,
	editorDocument,
	inspector,
	nodeCard,
	nodeMenu,
	openEditor,
	tabTo,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";

// 注释框的新建和删除各只有一处（ADR 0027 第 8 条，#818）：新建只有多选节点时浮动工具条上的「新建注释框」，
// 删除只有检查器标题区的「删除注释框」。没有 Ctrl+G、Ctrl+Shift+G，节点菜单、多选的检查器里没有新建，
// 注释框的工具条上没有删除；移出最后一个成员时注释框留着，在检查器里删。只用键盘也能新建、改标题、删除。

/** 「取数」框着 fetch、dispatch；「收尾」只有 ping 一个成员。 */
const ANNOTATIONS: TestAnnotation[] = [
	{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"] },
	{ id: "annotation_2", title: "收尾", nodes: ["ping"] },
];

async function openScenario(page: Page, cp: Parameters<typeof publishPackage>[0]) {
	await publishPackage(cp);
	const id = await createScenario(cp, "日终数据处理", annotated(ANNOTATIONS, editorDocument));
	await openEditor(page, id);
	return id;
}

const canvasRegion = (page: Page) => page.getByRole("region", { name: /^编排画布/ });
const undoButton = (page: Page) => dock(page).getByRole("button", { name: "撤销" });
const frames = (page: Page) => page.locator("[data-annotation]");
const warnings = (page: Page, n: number) => page.getByRole("button", { name: `${n} 条警告` });

test("新建注释框只有多选的浮动工具条：Ctrl+G、节点菜单、多选的检查器、多选里的右键都不新建", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	await expect(frames(page)).toHaveCount(2);

	// 多选 entry、ping，焦点在节点卡片上按 Ctrl+G：什么也不新建。
	await nodeCard(page, "entry").click();
	await nodeCard(page, "sub_ping").click({ modifiers: ["ControlOrMeta"] });
	await expect(selectionToolbar(page)).toBeVisible();
	await page.keyboard.press("ControlOrMeta+g");
	await afterKeys(page);
	await expect(frames(page)).toHaveCount(2);
	await expect(undoButton(page)).toBeDisabled();

	// 多选的检查器只有删除选中的节点。
	await expect(inspector(page).getByRole("heading", { name: "已选 2 个节点" })).toBeVisible();
	await expect(inspector(page).getByRole("button", { name: /注释框/ })).toHaveCount(0);

	// 多选里的节点右键：收成单选，节点菜单里没有新建。
	await nodeCard(page, "sub_ping").click({ button: "right" });
	await expect(nodeMenu(page)).toBeVisible();
	await expect(nodeMenu(page).getByRole("menuitem", { name: /添加注释框|新建注释框/ })).toHaveCount(
		0,
	);
	await expect(nodeMenu(page).getByRole("menuitem", { name: /^加入注释框/ })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(nodeMenu(page)).toHaveCount(0);
	await expect(selectionToolbar(page)).toHaveCount(0);

	// 只有浮动工具条上的按钮能新建：选中这个注释框，标题输入框拿到焦点。
	await nodeCard(page, "entry").click();
	await nodeCard(page, "sub_ping").click({ modifiers: ["ControlOrMeta"] });
	await expect(selectionToolbar(page).getByRole("button")).toHaveCount(1);
	await selectionToolbar(page).getByRole("button", { name: "新建注释框" }).click();
	await expect(frames(page)).toHaveCount(3);
	await expect(annotationTitleBox(page)).toBeFocused();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/entry/, /sub_ping/]);
});

test("删除注释框只有检查器：工具条上没有删除，Ctrl+Shift+G、Delete 都不删", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	await annotationBand(page, "取数").click();
	const bar = page.getByRole("toolbar", { name: "注释框 取数 的工具条" });
	await expect(bar).toBeVisible();
	await expect(bar.getByRole("button")).toHaveCount(1);
	await expect(bar.getByRole("button", { name: /删除/ })).toHaveCount(0);

	// 焦点在画布区域上（以前 Ctrl+Shift+G 在这里删除选中的注释框）。
	await canvasRegion(page).focus();
	await page.keyboard.press("ControlOrMeta+Shift+g");
	await page.keyboard.press("Delete");
	await afterKeys(page);
	await expect(annotationFrame(page, "annotation_1")).toBeVisible();
	await expect(undoButton(page)).toBeDisabled();

	// 检查器的删除按钮：节点不动，一步撤销。
	await deleteAnnotationButton(page).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await undoButton(page).click();
	await expect(annotationFrame(page, "annotation_1")).toBeVisible();
});

test("移出最后一个成员：注释框留着，没有成员、画布上不画；从检查结果回到它，在检查器里删除，保存", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);
	await nodeCard(page, "ping").click({ button: "right" });
	await nodeMenu(page)
		.getByRole("menuitem", { name: /^移出注释框/ })
		.click();
	await page
		.getByRole("menu", { name: "移出注释框" })
		.getByRole("menuitem", { name: /收尾/ })
		.click();
	await expect(annotationFrame(page, "annotation_2")).toHaveCount(0);
	await expect(warnings(page, 1)).toBeVisible();

	// 检查结果里「没有成员」的警告：「前往」选中它，检查器里成员是空的。
	await warnings(page, 1).click();
	await inspector(page)
		.getByRole("listitem")
		.filter({ hasText: "注释框「收尾」（annotation_2）没有成员" })
		.getByRole("button", { name: "前往" })
		.click();
	await expect(inspector(page).getByRole("heading", { name: "收尾" })).toBeVisible();
	await expect(memberList(page).getByRole("listitem")).toHaveCount(0);
	await expect(inspector(page)).toContainText("没有成员，画布上不显示这个框。");

	await deleteAnnotationButton(page).click();
	await expect(warnings(page, 1)).toHaveCount(0);
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(await savedAnnotations(controlPlane, id)).toEqual([
		{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"], subflows: [] },
	]);
});

test("快捷键面板里没有 Ctrl G、Ctrl Shift G，有 Shift 加方向键加选节点", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	await page.locator("body").press("?");
	const canvasShortcuts = page
		.getByRole("dialog", { name: "快捷键" })
		.getByRole("region", { name: "编排画布" });
	await expect(canvasShortcuts.getByRole("term").first()).toBeVisible();
	await expect(canvasShortcuts.getByRole("term").filter({ hasText: /注释框/ })).toHaveCount(0);
	await expect(
		canvasShortcuts.getByRole("definition").filter({ hasText: /^Ctrl(Shift)?G$/ }),
	).toHaveCount(0);
	await expect(canvasShortcuts.getByRole("term").filter({ hasText: "加选节点" })).toBeVisible();
});

test("只用键盘：Shift+方向键多选、Tab 到浮动工具条新建注释框、改标题、保存，再在检查器里删除、保存", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);

	// Tab 进画布区域，方向键选中 entry，按住 Shift 加选 fetch。
	await tabTo(page, canvasRegion(page));
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "entry")).toBeFocused();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(nodeCard(page, "entry")).toHaveAttribute("aria-pressed", "true");
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "true");

	// Tab 一下就到浮动工具条的「新建注释框」（工具条排在节点卡片之后），Enter 新建。
	const create = selectionToolbar(page).getByRole("button", { name: "新建注释框" });
	await page.keyboard.press("Tab");
	await expect(create).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(annotationFrame(page, "annotation_3")).toBeVisible();

	// 焦点在标题输入框里，默认标题整段选中：直接输入就替换掉；Ctrl+S 在输入框里也保存。
	await expect(annotationTitleBox(page)).toBeFocused();
	await page.keyboard.type("开头两步");
	await expect(annotationBand(page, "开头两步")).toBeVisible();
	await page.keyboard.press("ControlOrMeta+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(await savedAnnotations(controlPlane, id)).toContainEqual({
		id: "annotation_3",
		title: "开头两步",
		nodes: ["entry", "fetch"],
		subflows: [],
	});

	// 删除：从标题输入框 Shift+Tab 往回走到标题区的「删除注释框」，Enter。
	await tabTo(page, deleteAnnotationButton(page), "Shift+Tab");
	await page.keyboard.press("Enter");
	await expect(annotationFrame(page, "annotation_3")).toHaveCount(0);
	// 按钮随检查器消失，焦点回到画布区域，方向键接着浏览节点。
	await expect(canvasRegion(page)).toBeFocused();
	await page.keyboard.press("ControlOrMeta+s");
	await expect(page.getByText("已保存为版本 3")).toBeVisible();
	expect((await savedAnnotations(controlPlane, id))?.map((a) => a.id)).toEqual([
		"annotation_1",
		"annotation_2",
	]);
});
