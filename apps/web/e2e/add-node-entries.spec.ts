import type { Locator, Page } from "@playwright/test";
import {
	addMenu,
	createEditorScenario,
	dock,
	edges,
	headOf,
	inspector,
	nodeCard,
	nodeMenu,
	openEditor,
	paneMenu,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box } from "./support";

// 编排画布上加节点只有两个入口（#816）：工具条最左侧的「＋」和 /，都打开添加节点菜单；新节点接在选中的节点后面，
// 没选中节点时接在主链的链尾。Tab、空白处右键、节点菜单、连线菜单、连线中点、从端口拖线到空白处都不再加节点。

const ORIGINAL = [
	"chain:dispatch->ping",
	"chain:entry->fetch",
	"chain:fetch->dispatch",
	"chain:sub_entry->sub_ping",
	"dispatch:dispatch->sub_entry",
];

const cards = (page: Page) => page.locator("[data-node-id]");

/** 连线上某一处的屏幕坐标：沿路径走过全长的比例 `t`。 */
const pointOn = (page: Page, id: string, t: number) =>
	page.locator(`[data-edge="${id}"]`).evaluate((el, t) => {
		const path = el as SVGPathElement;
		const ctm = path.getScreenCTM();
		if (!ctm) throw new Error("连线不可见");
		const p = path.getPointAtLength(path.getTotalLength() * t).matrixTransform(ctm);
		return { x: p.x, y: p.y };
	}, t);

/** 等元素停在一个位置上再量：刚加的节点会用一段动画移到视口中央，半路量到的端口位置和按下鼠标时对不上。 */
async function settledBox(locator: Locator) {
	let last = "";
	await expect
		.poll(async () => {
			const b = await box(locator);
			const now = `${Math.round(b.x)},${Math.round(b.y)}`;
			const same = now === last;
			last = now;
			return same;
		})
		.toBe(true);
	return box(locator);
}

/** 从端口按下，拖到右下方 `to` 处的空白处松开。 */
async function dragToBlank(page: Page, port: Locator, to: { dx: number; dy: number }) {
	const from = await settledBox(port);
	const x = from.x + from.width / 2;
	const y = from.y + from.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + to.dx / 2, y + to.dy / 2, { steps: 4 });
	await page.mouse.move(x + to.dx, y + to.dy, { steps: 4 });
	await page.mouse.up();
}

/** 一直按 Tab，直到 `target` 拿到焦点；返回按了几次。 */
async function tabTo(page: Page, target: Locator, limit = 40) {
	for (let presses = 1; presses <= limit; presses++) {
		await page.keyboard.press("Tab");
		if (await target.evaluate((el) => el === document.activeElement)) return presses;
	}
	throw new Error(`按了 ${limit} 次 Tab 还没到`);
}

test("Tab、空白处右键、节点菜单、连线菜单、连线中点、从端口拖线到空白处都不再加节点；快捷键面板里没有 Tab", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const count = await cards(page).count();

	// 焦点在节点卡片上按 Tab：照常切换焦点，不打开添加节点菜单。
	await nodeCard(page, "fetch").click();
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).not.toBeFocused();

	// 空白处右键：菜单里没有「添加节点」。
	await page.mouse.click(200, 640, { button: "right" });
	await expect(paneMenu(page)).toBeVisible();
	await expect(paneMenu(page).getByRole("menuitem", { name: /添加/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(paneMenu(page)).toHaveCount(0);

	// 节点菜单：没有「在后面添加节点」。
	await nodeCard(page, "fetch").click({ button: "right" });
	await expect(nodeMenu(page)).toBeVisible();
	await expect(nodeMenu(page).getByRole("menuitem", { name: /添加节点/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(nodeMenu(page)).toHaveCount(0);

	// 连线菜单：链上的连线只有「断开连线」。
	const near = await pointOn(page, "chain:fetch->dispatch", 0.3);
	await page.mouse.click(near.x, near.y, { button: "right" });
	const edgeMenu = page.getByRole("menu", { name: "连线菜单" });
	await expect(edgeMenu.getByRole("menuitem")).toHaveText(["断开连线Delete"]);
	await page.keyboard.press("Escape");
	await expect(edgeMenu).toHaveCount(0);

	// 悬停连线、移到中点：没有「＋」。
	const mid = await pointOn(page, "chain:fetch->dispatch", 0.5);
	await page.mouse.move(near.x, near.y);
	await page.mouse.move(mid.x, mid.y, { steps: 5 });
	// 悬停时连线高亮（水平的直线高度是 0，Playwright 判成不可见，所以看属性）。
	await expect(page.locator('[data-edge="chain:fetch->dispatch"]')).toHaveAttribute(
		"data-highlighted",
		"true",
	);
	await expect(page.getByRole("button", { name: "在此插入节点" })).toHaveCount(0);
	await expect(page.locator(".react-flow__edgelabel-renderer button")).toHaveCount(0);

	// 从链尾的链端口拖线到空白处：不弹菜单、不加节点，连线不变。
	await dragToBlank(
		page,
		nodeCard(page, "ping").locator('.react-flow__handle[data-handleid="chain"].source'),
		{ dx: 80, dy: 60 },
	);
	await expect(addMenu(page)).toHaveCount(0);
	await expect(cards(page)).toHaveCount(count);
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);

	// 从还没有调度连线的调度端口拖线到空白处：不弹新建子流程的表单。先在 ping 后面加一个异步任务节点（不勾选）。
	await nodeCard(page, "ping").click();
	await page.keyboard.press("/");
	await addMenu(page)
		.getByRole("option", { name: /异步任务/ })
		.click();
	await addMenu(page)
		.getByRole("form", { name: "添加异步任务" })
		.getByRole("button", { name: "添加" })
		.click();
	await expect(nodeCard(page, "async_1")).toBeVisible();
	await dragToBlank(
		page,
		nodeCard(page, "async_1").locator('.react-flow__handle[data-handleid="dispatch"].source'),
		{ dx: 80, dy: 150 },
	);
	await expect(addMenu(page)).toHaveCount(0);
	await expect(page.getByRole("form", { name: "新建子流程" })).toHaveCount(0);
	await expect(cards(page)).toHaveCount(count + 1);
	await expect(page.locator('[data-edge^="dispatch:async_1"]')).toHaveCount(0);

	// 快捷键面板：编排画布一组里加节点只有 /，没有 Tab。
	await page.locator("body").press("?");
	const canvasShortcuts = page
		.getByRole("dialog", { name: "快捷键" })
		.getByRole("region", { name: "编排画布" });
	const addRows = canvasShortcuts.locator("dl > div").filter({ hasText: "添加节点" });
	await expect(addRows).toHaveText(["添加节点/"]);
	await expect(canvasShortcuts.locator("kbd", { hasText: /^Tab$/ })).toHaveCount(0);
});

test("只用键盘：选中节点、按 / 加节点接在它后面、填字段、Ctrl+S 保存", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const canvas = page.getByRole("region", { name: /^编排画布/ });

	// Tab 进画布区域，方向键沿链选中 fetch（焦点跟着到卡片上）。
	await tabTo(page, canvas);
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "entry")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "true");

	// / 打开菜单，搜索框拿到焦点，菜单写明插在 fetch 和 dispatch 之间；输入后回车选中。
	await page.keyboard.press("/");
	const search = addMenu(page).getByRole("combobox", { name: "搜索节点类型" });
	await expect(search).toBeFocused();
	await expect(addMenu(page).getByText("新节点插在 fetch 和 dispatch 之间")).toBeVisible();
	await page.keyboard.type("ping");
	await expect(addMenu(page).getByRole("option").first()).toContainText("ping");
	await page.keyboard.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "ping_1")).toBeFocused();
	await expect
		.poll(() => edges(page))
		.toEqual(
			[
				"chain:dispatch->ping",
				"chain:entry->fetch",
				"chain:fetch->ping_1",
				"chain:ping_1->dispatch",
				"chain:sub_entry->sub_ping",
				"dispatch:dispatch->sub_entry",
			].sort(),
		);

	// Enter 把焦点交给检查器；Tab 走到 host 输入框，输入。
	await page.keyboard.press("Enter");
	const host = inspector(page).getByRole("combobox", { name: "输入 host" });
	await expect
		.poll(() => inspector(page).evaluate((el) => el.contains(document.activeElement)))
		.toBe(true);
	if (!(await host.evaluate((el) => el === document.activeElement))) await tabTo(page, host);
	await page.keyboard.type("10.0.0.1");
	await expect(host).toHaveText("10.0.0.1");

	// Ctrl+S 在输入框里也保存。
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	await expect(dock(page)).toBeVisible();
	const saved = (await headOf(controlPlane, id)) as unknown as {
		document: {
			nodes: { id: string; inputs?: Record<string, unknown> }[];
			edges: { from: string; to: string; kind: string }[];
		};
	};
	expect(saved.document.nodes.find((n) => n.id === "ping_1")?.inputs).toEqual({ host: "10.0.0.1" });
	expect(
		saved.document.edges.filter((e) => e.kind === "chain").map((e) => `${e.from}>${e.to}`),
	).toEqual([
		"entry>fetch",
		"fetch>ping_1",
		"ping_1>dispatch",
		"dispatch>ping",
		"sub_entry>sub_ping",
	]);
});
