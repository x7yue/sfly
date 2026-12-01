import type { Page } from "@playwright/test";
import {
	createEditorScenario,
	dock,
	edges,
	nodeCard,
	openEditor,
	switchMode,
} from "./editor-support";
import { expect, test } from "./fixtures";

// 连线的右键菜单（#185）。连线上不能加节点（#816，见 add-node-entries.spec.ts）；连线的端点不能拖动改接（#817，见 canvas-removed-edits.spec.ts）。

const edgeMenu = (page: Page) => page.getByRole("menu", { name: "连线菜单" });

const ORIGINAL = [
	"chain:dispatch->ping",
	"chain:entry->fetch",
	"chain:fetch->dispatch",
	"chain:sub_entry->sub_ping",
	"dispatch:dispatch->sub_entry",
];

/** 连线上某一处的屏幕坐标：沿路径走过全长的比例 `t`。 */
const pointOn = (page: Page, id: string, t: number) =>
	page.locator(`[data-edge="${id}"]`).evaluate((el, t) => {
		const path = el as SVGPathElement;
		const ctm = path.getScreenCTM();
		if (!ctm) throw new Error("连线不可见");
		const p = path.getPointAtLength(path.getTotalLength() * t).matrixTransform(ctm);
		return { x: p.x, y: p.y };
	}, t);

/** 在连线上（离起点三成处）右键。 */
async function rightClickEdge(page: Page, id: string) {
	const at = await pointOn(page, id, 0.3);
	await page.mouse.click(at.x, at.y, { button: "right" });
}

test("链上的连线和调度连线右键都只有「断开连线」；右键的连线高亮，Esc 关闭后焦点回到画布区域", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const menu = edgeMenu(page);

	await rightClickEdge(page, "chain:fetch->dispatch");
	await expect(menu.getByRole("menuitem")).toHaveText(["断开连线Delete"]);
	// 右键的连线高亮。
	await expect(page.locator('[data-edge="chain:fetch->dispatch"]')).toHaveAttribute(
		"data-highlighted",
		"true",
	);
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(page.getByRole("region", { name: /^编排画布/ })).toBeFocused();

	await rightClickEdge(page, "dispatch:dispatch->sub_entry");
	await expect(menu.getByRole("menuitem")).toHaveText(["断开连线Delete"]);
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
});

test("断开连线：菜单和 Delete 键都只删这一条连线，各是一步撤销", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const undo = dock(page).getByRole("button", { name: "撤销" });
	const cut = ORIGINAL.filter((e) => e !== "chain:fetch->dispatch");

	await rightClickEdge(page, "chain:fetch->dispatch");
	await edgeMenu(page)
		.getByRole("menuitem", { name: /断开连线/ })
		.click();
	await expect.poll(() => edges(page)).toEqual(cut);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(undo).toBeDisabled();

	// 调度连线同样可以断开。
	await rightClickEdge(page, "dispatch:dispatch->sub_entry");
	await edgeMenu(page)
		.getByRole("menuitem", { name: /断开连线/ })
		.click();
	await expect
		.poll(() => edges(page))
		.toEqual(ORIGINAL.filter((e) => e !== "dispatch:dispatch->sub_entry"));
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);

	// 点选连线后按 Delete：选中的节点先取消选中，只删连线。
	await nodeCard(page, "fetch").click();
	const at = await pointOn(page, "chain:fetch->dispatch", 0.3);
	await page.mouse.click(at.x, at.y);
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "false");
	await page.keyboard.press("Delete");
	await expect.poll(() => edges(page)).toEqual(cut);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(undo).toBeDisabled();

	// 快捷键面板写明 Delete 和 Backspace 都能删除节点、断开选中的连线：一行，名称一次，两个键。
	await page.locator("body").press("?");
	const shortcuts = page.getByRole("dialog", { name: "快捷键" });
	const deleteRows = shortcuts
		.getByRole("region", { name: "编排画布" })
		.locator("dl > div")
		.filter({ hasText: "删除节点 / 断开连线" });
	await expect(deleteRows).toHaveCount(1);
	await expect(deleteRows).toHaveText("删除节点 / 断开连线Delete或Backspace");
	await expect(deleteRows.locator("kbd")).toHaveText(["Delete", "Backspace"]);
});

test("运行状态模式下连线没有菜单", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const near = await pointOn(page, "chain:fetch->dispatch", 0.3);

	await switchMode(page, "run");
	await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);

	// 右键连线等同于右键空白处：只有「适配视图」。
	await page.mouse.click(near.x, near.y, { button: "right" });
	const paneMenu = page.getByRole("menu", { name: "画布菜单" });
	await expect(paneMenu.getByRole("menuitem")).toHaveText(["适配视图0"]);
	await expect(edgeMenu(page)).toHaveCount(0);
});
