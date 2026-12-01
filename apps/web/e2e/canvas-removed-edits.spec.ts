import type { Page } from "@playwright/test";
import {
	annotated,
	annotationBand,
	annotationTitleBox,
	type TestAnnotation,
} from "./annotation-support";
import {
	dock,
	edges,
	editorDocument,
	headOf,
	inspector,
	nodeCard,
	nodeMenu,
	openEditor,
	paneMenu,
	tabTo,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";

// 编排画布降为「读和小修」（ADR 0027 第 8 条，#817）：画布上没有排列所选、复制粘贴和创建副本，连线的端点不能拖动改接
// （要换一条连线就先断开再连），节点的显示名称和注释框的标题只在检查器里改（双击标题、F2、节点菜单都不再原地改名）。

const ORIGINAL = [
	"chain:dispatch->ping",
	"chain:entry->fetch",
	"chain:fetch->dispatch",
	"chain:sub_entry->sub_ping",
	"dispatch:dispatch->sub_entry",
];

/** 「取数」框着 fetch、dispatch（只有节点成员：以前选中它时工具条上有排列）。 */
const ANNOTATIONS: TestAnnotation[] = [
	{ id: "annotation_1", title: "取数", nodes: ["fetch", "dispatch"] },
];

/** 示例场景加上「取数」注释框和一个没连线的节点 spare（以前可以把连线的一端拖到它上面改接）。 */
async function openScenario(page: Page, cp: Parameters<typeof publishPackage>[0]) {
	await publishPackage(cp);
	const id = await createScenario(
		cp,
		"日终数据处理",
		annotated(ANNOTATIONS, {
			...editorDocument,
			nodes: [
				...editorDocument.nodes,
				{
					id: "spare",
					kind: "package",
					package: "demo-checks",
					node: "ping",
					position: { x: 300, y: 204 },
					inputs: { host: "h" },
				},
			],
		}),
	);
	await openEditor(page, id);
	return id;
}

const cards = (page: Page) => page.locator("[data-node-id]");
const NODE_COUNT = 7;
/** 画布上的输入框（原地改名的输入框以前就在这里）。 */
const canvasInputs = (page: Page) => page.locator(".react-flow").getByRole("textbox");
const outline = (page: Page) => page.getByRole("complementary", { name: "大纲" });

/** 场景没有被改动：节点、连线原样，撤销不可用，没有未保存的修改。 */
async function expectUnchanged(page: Page) {
	await expect(cards(page)).toHaveCount(NODE_COUNT);
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(dock(page).getByRole("button", { name: "撤销" })).toBeDisabled();
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);
}

/**
 * 确认前面的按键都已处理完：按 O 开关一次大纲，等它出现又消失。按键按顺序处理，大纲出现时前面的按键要是改了画布也已经画出来了；
 * 要断言「什么也没发生」时先过这一步，不靠固定等待。
 */
async function afterKeys(page: Page) {
	await page.keyboard.press("o");
	await expect(outline(page)).toBeVisible();
	await page.keyboard.press("o");
	await expect(outline(page)).toHaveCount(0);
}

/** 连线上某一处的屏幕坐标：沿路径走过全长的比例 `t`。 */
const pointOn = (page: Page, id: string, t: number) =>
	page.locator(`[data-edge="${id}"]`).evaluate((el, t) => {
		const path = el as SVGPathElement;
		const ctm = path.getScreenCTM();
		if (!ctm) throw new Error("连线不可见");
		const p = path.getPointAtLength(path.getTotalLength() * t).matrixTransform(ctm);
		return { x: p.x, y: p.y };
	}, t);

/** 节点卡片上链端口的中心：`source` 出口、`target` 入口。 */
async function portAt(page: Page, nodeId: string, type: "source" | "target") {
	const b = await nodeCard(page, nodeId)
		.locator(`.react-flow__handle[data-handleid="chain"].${type}`)
		.boundingBox();
	if (!b) throw new Error(`${nodeId} 的端口不可见`);
	return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** 按下 `from`，分几步拖到 `to` 松开。 */
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x + 30, from.y + 30, { steps: 4 });
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await page.mouse.up();
}

test("多选的工具条、注释框的工具条、多选的节点菜单里都没有排列", async ({ page, controlPlane }) => {
	await openScenario(page, controlPlane);

	// 多选：工具条上只有「新建注释框」，节点菜单里只有「添加注释框」。
	await nodeCard(page, "entry").click();
	await nodeCard(page, "ping").click({ modifiers: ["ControlOrMeta"] });
	const selectionBar = page.getByRole("toolbar", { name: "选中节点的工具条" });
	await expect(selectionBar).toBeVisible();
	await expect(selectionBar.getByRole("button")).toHaveCount(1);
	await expect(selectionBar.getByRole("button", { name: /新建注释框/ })).toBeVisible();
	await expect(selectionBar.getByRole("button", { name: /排列/ })).toHaveCount(0);

	await nodeCard(page, "ping").click({ button: "right" });
	await expect(nodeMenu(page).getByRole("menuitem")).toHaveText(["添加注释框CtrlG"]);
	await page.keyboard.press("Escape");
	await expect(nodeMenu(page)).toHaveCount(0);

	// 只有节点成员的注释框：工具条上只有颜色和删除。
	await annotationBand(page, "取数").click();
	const annotationBar = page.getByRole("toolbar", { name: "注释框 取数 的工具条" });
	await expect(annotationBar).toBeVisible();
	await expect(annotationBar.getByRole("button")).toHaveCount(2);
	await expect(annotationBar.getByRole("button", { name: "颜色：灰" })).toBeVisible();
	await expect(annotationBar.getByRole("button", { name: "删除注释框（节点不动）" })).toBeVisible();
	await expect(annotationBar.getByRole("button", { name: /排列/ })).toHaveCount(0);
	await expectUnchanged(page);
});

test("Ctrl+C、Ctrl+V、Ctrl+D 不复制、不粘贴、不创建副本：节点数不变，剪贴板不变", async ({
	page,
	context,
	controlPlane,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await openScenario(page, controlPlane);
	const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

	// 剪贴板里是以前「复制」写进去的节点：Ctrl+V 也不粘出节点。
	const copied = JSON.stringify({
		type: "sfly/node",
		node: { id: "ping", kind: "package", package: "demo-checks", node: "ping", inputs: {} },
	});
	await page.evaluate((text) => navigator.clipboard.writeText(text), copied);
	await nodeCard(page, "fetch").click();
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("ControlOrMeta+c");
	await page.keyboard.press("ControlOrMeta+d");
	await page.mouse.move(200, 640);
	await page.keyboard.press("ControlOrMeta+v");
	await afterKeys(page);
	expect(await clipboard()).toBe(copied);
	await expect(page.getByText(/已复制节点|创建副本|粘贴/)).toHaveCount(0);
	await expectUnchanged(page);
});

test("节点菜单里没有「创建副本」「复制」「重命名」，空白处菜单里没有「粘贴」", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);

	for (const id of ["fetch", "entry", "sub_entry"]) {
		await nodeCard(page, id).click({ button: "right" });
		const menu = nodeMenu(page);
		await expect(menu).toBeVisible();
		await expect(menu.getByRole("menuitem").first()).toHaveText("复制节点 ID");
		await expect(menu.getByRole("menuitem", { name: /创建副本|重命名/ })).toHaveCount(0);
		await expect(menu.getByRole("menuitem", { name: "复制", exact: true })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(menu).toHaveCount(0);
	}

	await page.mouse.click(200, 640, { button: "right" });
	await expect(paneMenu(page)).toBeVisible();
	await expect(paneMenu(page).getByRole("menuitem").first()).toHaveText("整理布局AltShiftF");
	await expect(paneMenu(page).getByRole("menuitem", { name: /粘贴/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(paneMenu(page)).toHaveCount(0);
});

test("连线的端点不能拖动改接：没有改接的拖动区，按住连线的一端拖到别的节点的端口上松开，连线不变", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	await expect(page.locator(".react-flow__edgeupdater")).toHaveCount(0);

	// 以前：dispatch → ping 的终点拖到 spare 的入口上就改接成 dispatch → spare。现在那里没有改接的拖动区，
	// 按下去的是 ping 的卡片：拖的是节点本身（移动了 ping），连线照旧。撤销这次移动之后场景和打开时一样。
	await drag(
		page,
		await pointOn(page, "chain:dispatch->ping", 0.97),
		await portAt(page, "spare", "target"),
	);
	await expect(cards(page)).toHaveCount(NODE_COUNT);
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await page.keyboard.press("ControlOrMeta+z");
	await expectUnchanged(page);

	// 以前：起点拖到 spare 的出口上就改接成 spare → ping。现在按在起点上是从 dispatch 的出口拖一条新的连线，
	// 出口不能作为连线的终点，松开后什么也不连。
	await drag(
		page,
		await pointOn(page, "chain:dispatch->ping", 0.03),
		await portAt(page, "spare", "source"),
	);
	await expectUnchanged(page);
});

test("双击标题、F2 都不进入原地改名：节点和注释框都一样，名称只在检查器里改", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	const title = nodeCard(page, "fetch").locator('[data-slot="base-node-title"]');

	// 节点：双击标题只是选中它；F2 什么也不做。
	await title.dblclick();
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("F2");
	await afterKeys(page);
	await expect(canvasInputs(page)).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toHaveAttribute("role", "button");
	await expect(inspector(page).getByRole("textbox", { name: "显示名称" })).not.toBeFocused();

	// 注释框：双击标题只是选中它；F2 什么也不做。
	await annotationBand(page, "取数").dblclick();
	await expect(annotationBand(page, "取数")).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("F2");
	await afterKeys(page);
	await expect(canvasInputs(page)).toHaveCount(0);
	await expect(annotationTitleBox(page)).not.toBeFocused();
	await expectUnchanged(page);
});

test("快捷键面板里没有复制节点、粘贴节点、创建副本、重命名（F2）", async ({
	page,
	controlPlane,
}) => {
	await openScenario(page, controlPlane);
	await page.locator("body").press("?");
	const canvasShortcuts = page
		.getByRole("dialog", { name: "快捷键" })
		.getByRole("region", { name: "编排画布" });
	await expect(canvasShortcuts.getByRole("term").first()).toBeVisible();
	await expect(
		canvasShortcuts.getByRole("term").filter({ hasText: /复制|粘贴|副本|重命名/ }),
	).toHaveCount(0);
	await expect(canvasShortcuts.locator("kbd", { hasText: /^F2$/ })).toHaveCount(0);
	await expect(
		canvasShortcuts.getByRole("definition").filter({ hasText: /^Ctrl[CVD]$/ }),
	).toHaveCount(0);
});

test("只用键盘在检查器里改节点的显示名称和注释框的标题，Ctrl+S 保存", async ({
	page,
	controlPlane,
}) => {
	const id = await openScenario(page, controlPlane);
	const canvas = page.getByRole("region", { name: /^编排画布/ });

	// 节点：Tab 进画布区域，方向键沿链选中 fetch；Enter 把焦点移到检查器（当前页签的第一个控件），
	// Shift+Tab 往回走到上面的「显示名称」。
	await tabTo(page, canvas);
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "entry")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect
		.poll(() => inspector(page).evaluate((el) => el.contains(document.activeElement)))
		.toBe(true);
	const nameBox = inspector(page).getByRole("textbox", { name: "显示名称" });
	await tabTo(page, nameBox, "Shift+Tab");
	await page.keyboard.type("拉取快照");
	await expect(nodeCard(page, "fetch").locator('[data-slot="base-node-title"]')).toHaveText(
		"拉取快照",
	);

	// 注释框：Esc 回到节点，O 打开大纲，Tab 走到注释框的标题按 Enter 选中它，再 Tab 往后走到检查器的标题输入框。
	await page.keyboard.press("Escape");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("o");
	await expect(outline(page)).toBeVisible();
	await tabTo(
		page,
		outline(page)
			.getByRole("region", { name: "注释框 取数" })
			.getByRole("button", { name: /^取数/ }),
	);
	await page.keyboard.press("Enter");
	await expect(annotationBand(page, "取数")).toHaveAttribute("aria-pressed", "true");
	await expect(inspector(page).getByRole("heading", { name: "取数" })).toBeVisible();
	await tabTo(page, annotationTitleBox(page));
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("准备数据");
	await expect(annotationBand(page, "准备数据")).toBeVisible();

	// Ctrl+S 在输入框里也保存。
	await page.keyboard.press("ControlOrMeta+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const saved = (await headOf(controlPlane, id)) as unknown as {
		document: {
			nodes: { id: string; display_name?: string }[];
			annotations: { id: string; title: string }[];
		};
	};
	expect(saved.document.nodes.find((n) => n.id === "fetch")?.display_name).toBe("拉取快照");
	expect(saved.document.annotations.find((a) => a.id === "annotation_1")?.title).toBe("准备数据");
});
