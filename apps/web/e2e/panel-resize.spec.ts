import type { Locator, Page } from "@playwright/test";
import {
	createEditorScenario,
	dock,
	inspector,
	nodeCard,
	openEditor,
	switchMode,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { runningScenario } from "./monitor-scenario";
import { box, createScenario, publishPackage, scenarioUsing } from "./support";

// 检查器和运行抽屉拖动左边缘调宽（#188）：宽度记在浏览器里，所有场景共用。

const inspectorHandle = (page: Page) => page.getByRole("separator", { name: "调整检查器宽度" });

const widthOf = async (locator: Locator) => Math.round((await box(locator)).width);

/** 按住拖动条横向拖动 dx（负数往左，面板变宽）。 */
async function drag(page: Page, handle: Locator, dx: number) {
	const b = await box(handle);
	const x = b.x + b.width / 2;
	const y = b.y + b.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + dx / 2, y, { steps: 4 });
	await page.mouse.move(x + dx, y, { steps: 4 });
	await page.mouse.up();
}

/** 打开画布，等检查器出现（要量它的宽度）。 */
async function openWithInspector(page: Page, id: string, node = "sub_ping") {
	await openEditor(page, id, node);
	await expect(inspector(page)).toBeVisible();
}

test("检查器：默认 400px，拖动左边缘调宽，限制在 360px 到「视口宽度的 50% 与凹槽宽度减 750px 里小的那个」（1920 宽是 827）；刷新、换场景后保持；窗口缩小时收回；双击恢复默认", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	const other = await createScenario(controlPlane, "另一个场景", scenarioUsing("agent-a"));
	await openWithInspector(page, id);
	expect(await widthOf(inspector(page))).toBe(400);

	await drag(page, inspectorHandle(page), -20);
	await expect.poll(() => widthOf(inspector(page))).toBe(420);
	// 右边缘不动：往左变宽。主画板右沿到 1920-8（外留白），减 1px 描边和检查器右侧的 12px 边距是 1899。
	const b = await box(inspector(page));
	expect(Math.round(b.x + b.width)).toBe(1920 - 8 - 1 - 12);

	// 上限按画布凹槽（1920×1080 下 1654 宽）算：凹槽宽度减去给画布留的 750px（小地图、工具条与间距）是 904，
	// 视口宽度的一半是 960（凹槽的一半 827），取小的 827；下限 360。
	await drag(page, inspectorHandle(page), -900);
	await expect.poll(() => widthOf(inspector(page))).toBe(827);
	await drag(page, inspectorHandle(page), 900);
	await expect.poll(() => widthOf(inspector(page))).toBe(360);

	await drag(page, inspectorHandle(page), -32);
	await expect.poll(() => widthOf(inspector(page))).toBe(392);
	await page.reload();
	await expect(inspector(page)).toBeVisible();
	expect(await widthOf(inspector(page))).toBe(392);
	await openWithInspector(page, other, "ping");
	expect(await widthOf(inspector(page))).toBe(392);

	// 窗口缩小：按上限收回（1000 宽时侧栏收成 64，凹槽 910 宽减 750 不到下限，用下限 360）；放大后回到保存的宽度。
	await page.setViewportSize({ width: 1000, height: 800 });
	await expect.poll(() => widthOf(inspector(page))).toBe(360);
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect.poll(() => widthOf(inspector(page))).toBe(392);

	await inspectorHandle(page).dblclick();
	await expect.poll(() => widthOf(inspector(page))).toBe(400);
	await page.reload();
	await expect(inspector(page)).toBeVisible();
	expect(await widthOf(inspector(page))).toBe(400);
});

test("检查器调宽手柄可以用键盘：聚焦后左右方向键调整，Enter 恢复默认", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openWithInspector(page, id);
	const handle = inspectorHandle(page);
	await handle.focus();
	await expect(handle).toBeFocused();
	// 读屏拿到范围与当前值（默认大小也有值），以及怎么用的说明。
	await expect(handle).toHaveAttribute("aria-valuemin", "360");
	// 1920×1080 下凹槽 1654 宽：min(1654×50%=827, 1654−750=904) = 827。
	await expect(handle).toHaveAttribute("aria-valuemax", "827");
	await expect(handle).toHaveAttribute("aria-valuenow", "400");
	await expect(handle).toHaveAccessibleDescription(/方向键.*双击或按 Enter 恢复默认/);
	// 每按一次 16px：400 → 416 → 432……到上限 827 停住（比上限只差不到一步）。
	await page.keyboard.press("ArrowLeft");
	await expect.poll(() => widthOf(inspector(page))).toBe(416);
	await page.keyboard.press("ArrowLeft");
	await expect.poll(() => widthOf(inspector(page))).toBe(432);
	for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowLeft");
	await expect.poll(() => widthOf(inspector(page))).toBe(827);
	await expect(handle).toHaveAttribute("aria-valuenow", "827");
	await page.keyboard.press("ArrowRight");
	await expect.poll(() => widthOf(inspector(page))).toBe(811);
	// 不小于下限：一路按到 360，再按仍停在 360。
	for (let i = 0; i < 32; i++) await page.keyboard.press("ArrowRight");
	await expect.poll(() => widthOf(inspector(page))).toBe(360);
	await page.keyboard.press("ArrowRight");
	await expect.poll(() => widthOf(inspector(page))).toBe(360);
	await page.keyboard.press("ArrowLeft");
	await expect.poll(() => widthOf(inspector(page))).toBe(376);
	await page.keyboard.press("Enter");
	await expect.poll(() => widthOf(inspector(page))).toBe(400);
	await expect(handle).toHaveAttribute("aria-valuenow", "400");
	await expect(handle).toBeFocused();
	// 方向键调宽时不切换画布上的选中节点。
	await expect(nodeCard(page, "entry")).toHaveAttribute("aria-pressed", "false");
});

test("适配视图和定位节点按检查器的实际宽度避让", async ({ page, controlPlane, connectAgent }) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	const doc = scenarioUsing("agent-a");
	const id = await createScenario(controlPlane, "巡检", {
		...doc,
		nodes: doc.nodes.map((n) => (n.id === "ping" ? { ...n, agent: "ghost" } : n)),
	});
	await openWithInspector(page, id, "ping");
	await drag(page, inspectorHandle(page), -900);
	await expect.poll(() => widthOf(inspector(page))).toBe(827);

	const expectClear = async (nodeId: string) => {
		await expect
			.poll(async () => {
				const node = await box(nodeCard(page, nodeId));
				return node.x > 0 && node.x + node.width < (await box(inspector(page))).x;
			})
			.toBe(true);
	};
	// 工具条让到检查器左边，不被挡住。
	const toolbar = await box(dock(page));
	expect(toolbar.x + toolbar.width).toBeLessThan((await box(inspector(page))).x);
	expect(toolbar.x).toBeGreaterThanOrEqual(0);
	await dock(page).getByRole("button", { name: "适配视图" }).click();
	for (const node of doc.nodes) await expectClear(node.id);

	// 定位节点：运行抽屉里预检问题的「前往」。
	await page.getByRole("button", { name: "运行", exact: true }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	await drawer.getByRole("button", { name: "前往 ping" }).click();
	await expect(nodeCard(page, "ping")).toHaveAttribute("aria-pressed", "true");
	await expectClear("ping");
	// 定位后节点在空出来的区域中间，而不是贴着检查器。视口要用 200ms 平移过去：上面的「不被挡住」在平移
	// 开始前就成立了，所以位置也放进等待条件，不在半路量一次就下结论（#281）。
	await expect
		.poll(async () => {
			const node = await box(nodeCard(page, "ping"));
			const region = await box(page.locator("[data-canvas-region]"));
			const panel = await box(inspector(page));
			// 凹槽里让开检查器和右边距（12）后剩下的区域的中心。
			const free = region.x + (region.width - (panel.width + 12)) / 2;
			return Math.abs(node.x + node.width / 2 - free);
		})
		.toBeLessThan(40);
});

test("运行状态模式的检查器使用同一个宽度，也可以调宽", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	await openWithInspector(page, scenarioId, "verify");
	// 编辑模式的默认宽度是 400；往左拖 20 到 420（1920 宽时上限 827）。
	await drag(page, inspectorHandle(page), -20);
	await expect.poll(() => widthOf(inspector(page))).toBe(420);

	await switchMode(page, "run");
	await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);
	await expect(inspector(page)).toBeVisible();
	expect(await widthOf(inspector(page))).toBe(420);
	await drag(page, inspectorHandle(page), -900);
	await expect.poll(() => widthOf(inspector(page))).toBe(827);

	await page.getByRole("group", { name: "模式" }).getByRole("button", { name: /编辑/ }).click();
	await expect(page.getByRole("button", { name: /保存/ })).toBeVisible();
	expect(await widthOf(inspector(page))).toBe(827);
});

test("运行抽屉：拖动左边缘调宽并记住；键盘可调；双击恢复默认", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "巡检", scenarioUsing("agent-a"));
	await page.goto("/orchestrations");
	const runButton = page
		.getByRole("article", { name: "巡检" })
		.getByRole("button", { name: "运行" });
	await runButton.click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	const handle = drawer.getByRole("separator", { name: "调整运行抽屉宽度" });
	await expect(drawer.getByRole("button", { name: "触发运行" })).toBeVisible();
	expect(await widthOf(drawer)).toBe(460);

	await drag(page, handle, -240);
	await expect.poll(() => widthOf(drawer)).toBe(700);
	// 上限是视口宽度的 50%（1920 → 960）。
	await drag(page, handle, -900);
	await expect.poll(() => widthOf(drawer)).toBe(960);
	await handle.focus();
	await page.keyboard.press("ArrowRight");
	await expect.poll(() => widthOf(drawer)).toBe(944);

	// 关闭后再打开、刷新后都保持。
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);
	await page.reload();
	await runButton.click();
	await expect(drawer.getByRole("button", { name: "触发运行" })).toBeVisible();
	expect(await widthOf(drawer)).toBe(944);

	await handle.dblclick();
	await expect.poll(() => widthOf(drawer)).toBe(460);
});
