import type { Page } from "@playwright/test";
import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import {
	addMenu,
	createEditorScenario,
	dock,
	editorDocument,
	inspector,
	nodeCard,
	openEditor,
	settleViewport,
	switchMode,
	withoutFollow,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { runningScenario } from "./monitor-scenario";
import { box, createScenario, expectFocusVisible, overlap, publishPackage } from "./support";

// 这里要看动效本身（脉冲、连线流动、过渡），不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

// 编排画布的布局与动效：检查器最宽时的画布、新节点的落点、子流程区域标题、连线选中、视口动画、工具条的方向键。

test("1440 宽检查器拖到最宽：画布留得下小地图和工具条，两者不重叠，工具条不贴着窗口边缘", async ({
	page,
	controlPlane,
}) => {
	// 默认视口是 1920×1080，那里上限由「凹槽 50%」决定（827）；这条用例专门看 1440 宽时「凹槽减 750 保留」决定上限（424）的窄分支。
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(() => localStorage.setItem("sfly.panel.width", "2000"));
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	// 小地图默认收起（#820），打开它再量。
	await dock(page).getByRole("button", { name: "小地图" }).click();

	const panel = await box(inspector(page));
	// 1440×900 的凹槽 1174×826（侧栏 240、顶栏 56、主画板 1px 描边）。上限 = 凹槽宽 1174 减去给画布留的 750px
	// （小地图 + 工具条 + 间距）= 424，视口 50% 是 720，取小的 424。
	expect(Math.round(panel.width)).toBe(424);
	// 高度跟随凹槽：826 − 上下边距 12+12 = 802。
	expect(Math.round(panel.height)).toBe(802);
	const toolbar = await box(dock(page));
	const minimap = await box(page.locator(".react-flow__minimap"));
	expect(toolbar.width).toBeLessThanOrEqual(542);
	expect(overlap(toolbar, minimap)).toBe(false);
	expect(toolbar.x).toBeGreaterThanOrEqual(minimap.x + minimap.width + 8);
	expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(panel.x - 8);
});

test("1280×800（侧栏自动收成图标轨）：检查器默认 400×702，收起的小地图 44×40 与工具条并排不重叠；展开的小地图同一行也放得下、同样不重叠；键盘可开关", async ({
	page,
	controlPlane,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();

	const panel = await box(inspector(page));
	// 窄于 1320px 侧栏自动收成 64 图标轨（docs/DESIGN-SYSTEM.md §3.4）：凹槽 1190×726。
	// 检查器默认 400（上限 1190-750=440，放得下）；高度 726-24=702。
	expect(Math.round(panel.width)).toBe(400);
	expect(Math.round(panel.height)).toBe(702);
	expect(Math.round((await box(page.getByRole("complementary", { name: "侧边栏" }))).width)).toBe(
		64,
	);

	const toolbar = await box(dock(page));
	// 默认小地图收起：44×40 的展开按钮，没有缩略图。
	await expect(page.locator(".react-flow__minimap")).toHaveCount(0);
	const expand = page.getByRole("button", { name: "展开小地图" });
	await expect(expand).toBeVisible();
	await expect(expand).toHaveAttribute("aria-expanded", "false");
	const collapsed = await box(expand);
	expect(Math.round(collapsed.width)).toBe(44);
	expect(Math.round(collapsed.height)).toBe(40);
	expect(overlap(toolbar, collapsed)).toBe(false);
	expect(collapsed.x + collapsed.width).toBeLessThanOrEqual(toolbar.x - 4);
	expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(panel.x - 8);

	// 键盘展开：Enter 打开小地图（缩略图 144×64，面板 160×104，标题「概览」）。凹槽 1190 宽，展开的 160 与工具条、检查器同一行放得下：
	// 边距 12 + 160 + 间距 4 + 工具条 542 + 间距 8 + 检查器 400 + 边距 12 = 1138 ≤ 1190，不抬到工具条上方。
	await expand.focus();
	await page.keyboard.press("Enter");
	await expect(page.locator(".react-flow__minimap")).toBeVisible();
	const thumb = await box(page.locator(".react-flow__minimap"));
	expect(Math.round(thumb.width)).toBe(144);
	expect(Math.round(thumb.height)).toBe(64);
	const collapse = page.getByRole("button", { name: "收起小地图" });
	await expect(collapse).toHaveAttribute("aria-expanded", "true");
	await expect(collapse).toContainText("概览");
	const header = await box(collapse);
	// 外框 160×104（标题按钮在 1px 边框内是 158 宽）。
	const outer = await collapse.evaluate((el) => {
		const r = el.parentElement?.getBoundingClientRect();
		if (!r) throw new Error("小地图外框不在");
		return { x: r.x, y: r.y, width: r.width, height: r.height };
	});
	expect(Math.round(outer.width)).toBe(160);
	expect(Math.round(outer.height)).toBe(104);
	expect(Math.round(header.width)).toBe(158);
	const expandedPanel = outer;
	expect(overlap(toolbar, expandedPanel)).toBe(false);
	expect(expandedPanel.x + expandedPanel.width).toBeLessThanOrEqual(toolbar.x - 4);
	expect(expandedPanel.y + expandedPanel.height).toBeLessThanOrEqual(
		toolbar.y + toolbar.height + 20,
	);
	// 同一行、贴同一条底边（12px 边距）：展开后只往上长高。
	expect(Math.round(expandedPanel.y + expandedPanel.height)).toBe(
		Math.round(collapsed.y + collapsed.height),
	);
	expect(thumb.y).toBeGreaterThanOrEqual(header.y + 30 - 1);
	expect(thumb.y + thumb.height).toBeLessThanOrEqual(expandedPanel.y + expandedPanel.height + 1);
	// 展开的小地图同样不压住检查器。
	expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(panel.x - 8);

	// 键盘收起：回到 44×40 的按钮，缩略图从 DOM 里拿掉。
	await collapse.focus();
	await page.keyboard.press("Enter");
	await expect(page.locator(".react-flow__minimap")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "展开小地图" })).toBeVisible();
});

test("不连线的新节点不盖住子流程区域：视口中心落在区域里时，新加的子流程入口挪到区域外", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const region = page.getByRole("region", { name: "子流程 sub_entry" });

	// 在大纲里点 sub_ping：画面以它为中心（让开大纲），收起大纲后视口中心落在子流程区域里。
	// 没连到链上的新节点只剩子流程入口（#816、#817），它落在视口中心。
	await dock(page).getByRole("button", { name: "大纲" }).click();
	const outline = page.getByRole("complementary", { name: "大纲" });
	await outline.getByRole("button", { name: /sub_ping/ }).click();
	await settleViewport(page);
	await outline.getByRole("button", { name: "收起大纲" }).click();
	const area = await box(region);
	const room = await box(page.locator("[data-canvas-region]"));
	const panel = await box(inspector(page));
	const center = { x: (room.x + panel.x) / 2, y: room.y + room.height / 2 };
	expect(
		center.x > area.x &&
			center.x < area.x + area.width &&
			center.y > area.y &&
			center.y < area.y + area.height,
		"视口中心在子流程区域里",
	).toBe(true);

	await nodeCard(page, "sub_ping").click();
	await page.keyboard.press("/");
	const menu = addMenu(page);
	await menu.getByRole("option", { name: /子流程入口/ }).click();
	await menu.getByRole("textbox", { name: "子流程名称" }).fill("甲");
	await page.keyboard.press("Enter");
	await expect(nodeCard(page, "subflow_1")).toBeVisible();

	const added = await box(nodeCard(page, "subflow_1"));
	expect(overlap(added, await box(region))).toBe(false);
	for (const other of ["entry", "fetch", "dispatch", "ping", "sub_entry", "sub_ping"]) {
		expect(overlap(added, await box(nodeCard(page, other))), other).toBe(false);
	}
});

test("子流程区域标题栏：默认只写节点数（12/16 fg-3），不再写触发方式；名字完整留着", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	const narrow = await createScenario(controlPlane, "单节点子流程", {
		...editorDocument,
		nodes: editorDocument.nodes
			.filter((n) => n.id !== "sub_ping")
			.map((n) => (n.id === "sub_entry" ? { ...n, name: "回显" } : n)),
		edges: editorDocument.edges.filter((e) => e.to !== "sub_ping"),
	});
	await openEditor(page, narrow, "sub_entry");

	const region = page.getByRole("region", { name: "子流程 回显" });
	await expect(region.getByText("回显", { exact: true })).toBeVisible();
	expect(
		await region
			.getByText("回显", { exact: true })
			.evaluate((el) => el.scrollWidth <= el.clientWidth),
	).toBe(true);
	await expect(region.getByText("1 个节点", { exact: true })).toBeVisible();
	await expect(region.getByText(/触发/)).toHaveCount(0);

	const wide = await createScenario(controlPlane, "宽区域", editorDocument);
	await openEditor(page, wide);
	const wideRegion = page.getByRole("region", { name: "子流程 sub_entry" });
	await expect(wideRegion.getByText("2 个节点", { exact: true })).toBeVisible();
	await expect(wideRegion.getByText(/触发/)).toHaveCount(0);
});

test("运行状态里选中执行中的节点：进入它的连线仍是青色 2px 虚线（6 6）流动，选中只加粗", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	// 线宽按缩放换算（max(2px, 2px/缩放)）：跟随执行移动视口时前后两次读数会因缩放不同而不可比。
	await withoutFollow(page);
	await page.goto(`/orchestrations/${scenarioId}`);
	await switchMode(page, "run");
	const live = page.locator('[data-edge="chain:spawn->verify"]');
	await expect(live).toHaveAttribute("data-run", "live");
	const read = () =>
		live.evaluate((el) => {
			const s = getComputedStyle(el);
			return {
				stroke: s.stroke,
				dash: s.strokeDasharray,
				animation: s.animationName,
				width: Number.parseFloat(s.strokeWidth),
			};
		});
	const before = await read();
	expect(before.dash).toMatch(/^6px[, ]+6px$/);
	expect(before.animation).toBe("edge-flow");

	await nodeCard(page, "verify").click();
	await expect(live).toHaveAttribute("data-highlighted", "true");
	const after = await read();
	expect(after.stroke).toBe(before.stroke);
	expect(after.dash).toBe(before.dash);
	expect(after.animation).toBe("edge-flow");
	expect(after.width).toBeGreaterThan(before.width);
});

test("编辑时选中节点：相关连线是静态的选中色虚线，不流动；开启「减少动效」时也不流动", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const link = page.locator('[data-edge="chain:fetch->dispatch"]');
	const look = () =>
		link.evaluate((el) => {
			const s = getComputedStyle(el);
			return {
				name: s.animationName,
				dash: s.strokeDasharray,
				animations: el.getAnimations().length,
			};
		});
	const idle = await look();
	expect(idle).toEqual({ name: "none", dash: "none", animations: 0 });
	await nodeCard(page, "fetch").click();
	const selected = await look();
	expect(selected.name).toBe("none");
	expect(selected.dash).toMatch(/^6px[, ]+5px$/);
	expect(selected.animations).toBe(0);

	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(await look()).toEqual(selected);
});

/** 点一下工具条上的按钮，看这之后 0.5 秒里视口的变换一共出现过几个不同的值（包含点之前的那个）。 */
const viewportSteps = (page: Page, button: string) =>
	page.evaluate(async (label) => {
		const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
		const target = document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
		if (!viewport || !target) throw new Error("没有画布");
		const seen = new Set<string>();
		seen.add(viewport.style.transform);
		target.click();
		const end = performance.now() + 500;
		while (performance.now() < end) {
			seen.add(viewport.style.transform);
			await new Promise((resolve) => requestAnimationFrame(resolve));
		}
		return seen.size;
	}, button);

test("视口动画受「减少动效」控制：缩放按钮、适配视图一步到位", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	expect(await viewportSteps(page, "放大")).toBeGreaterThan(3);
	expect(await viewportSteps(page, "适配视图")).toBeGreaterThan(3);

	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(await viewportSteps(page, "放大")).toBe(2);
	expect(await viewportSteps(page, "适配视图")).toBe(2);
});

test("画布工具条是一个 Tab 停靠点：← → 在按钮之间移动并首尾相接，Tab 直接离开", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const buttons = dock(page).getByRole("button");
	const first = buttons.first();
	const last = buttons.last();
	await expect(first).toHaveAccessibleName("添加节点");
	await expect(last).toHaveAccessibleName("检查器");

	// 只有一个按钮在 Tab 顺序里。
	const stops = await dock(page)
		.locator("button")
		.evaluateAll((els) => els.filter((el) => (el as HTMLElement).tabIndex >= 0).length);
	expect(stops).toBe(1);

	await first.focus();
	await page.keyboard.press("ArrowRight");
	await expect(dock(page).getByRole("button", { name: "指针" })).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(dock(page).getByRole("button", { name: "抓手" })).toBeFocused();
	await last.focus();
	await page.keyboard.press("ArrowRight");
	await expect(first).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await expect(last).toBeFocused();
	// 撤销、重做还不能用，方向键跳过它们。
	await dock(page).getByRole("button", { name: "适配视图" }).focus();
	await page.keyboard.press("ArrowRight");
	await expect(dock(page).getByRole("button", { name: "整理布局" })).toBeFocused();

	// 回到工具条时落在刚才的按钮上；Tab 离开工具条，不会逐个经过其余按钮。
	await page.keyboard.press("Tab");
	expect(
		await page.evaluate(() => document.activeElement?.closest('[role="toolbar"]') === null),
	).toBe(true);
});

test("画布节点的键盘焦点环在选中描边外面，离卡片外沿 9px", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await page.getByRole("region", { name: /^编排画布/ }).focus();
	await page.keyboard.press("ArrowRight");
	await expectFocusVisible(nodeCard(page, "entry"));
	const ring = await nodeCard(page, "entry").evaluate((el) => {
		const s = getComputedStyle(el);
		return { style: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset };
	});
	expect(ring).toEqual({ style: "solid", width: "2px", offset: "9px" });
});

test("选中执行失败的节点：进入它的连线保持红色", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await page.goto(`/orchestrations/${scenarioId}`);
	await switchMode(page, "run");
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 漏拦");
	const failed = page.locator('[data-edge="chain:spawn->verify"]');
	await expect(failed).toHaveAttribute("data-run", "failed");
	const stroke = await failed.evaluate((el) => getComputedStyle(el).stroke);
	await nodeCard(page, "verify").click();
	await expect(failed).toHaveAttribute("data-highlighted", "true");
	expect(await failed.evaluate((el) => getComputedStyle(el).stroke)).toBe(stroke);
});

test("运行状态的版本文档到了：连线不被卸掉重装，已经变红的连线还是页面上的同一个元素、仍是红色（#832）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await page.goto(`/orchestrations/${scenarioId}`);
	// 运行绑定的版本文档先扣住：连线先按编辑中的节点着色变红，文档到了画布再换成它的节点。
	const VERSION = /\/orchestrations\/[^/?]+\/versions\/\d+(\?|$)/;
	let release = () => {};
	const held = new Promise<void>((done) => {
		release = done;
	});
	await page.route(VERSION, async (route) => {
		await held;
		await route.continue();
	});
	await switchMode(page, "run");
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 漏拦");
	const failed = page.locator('[data-edge="chain:spawn->verify"]');
	await expect(failed).toHaveAttribute("data-run", "failed");
	const edge = await failed.elementHandle();
	const red = await failed.evaluate((el) => getComputedStyle(el).stroke);
	const arrived = page.waitForResponse(VERSION);
	release();
	await arrived;
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	expect(await edge?.evaluate((el) => el.isConnected)).toBe(true);
	expect(await edge?.evaluate((el) => getComputedStyle(el).stroke)).toBe(red);
});

test("画布的工具光标和视口门户样式真的套上了：抓手工具下节点显示抓手，视口门户不接收指针（#334）", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	// Tailwind 的任意值里下划线默认变成空格：`react-flow__viewport-portal` 要转义成 `\_` 才写得出这个类名。
	expect(
		await page
			.locator(".react-flow__viewport-portal")
			.evaluate((el) => getComputedStyle(el).pointerEvents),
	).toBe("none");

	// 抓手工具下拖节点是平移画布，光标也显示抓手（指针工具下节点能拖动，React Flow 自己写的就是抓手）。
	await dock(page).getByRole("button", { name: "抓手" }).click();
	expect(await nodeCard(page, "fetch").evaluate((el) => getComputedStyle(el).cursor)).toBe("grab");
});
