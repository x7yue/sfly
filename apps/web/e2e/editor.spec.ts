import type { Locator, Page } from "@playwright/test";
import {
	createEditorScenario,
	dock,
	draftNode,
	headOf,
	inspector,
	nodeCard,
	nodeMenu,
	openEditor,
	revealNodes,
	typedDocument,
	typedNodes,
	zoomLevel,
} from "./editor-support";
import { expect, test } from "./fixtures";
import {
	box,
	createScenario,
	expectFocusVisible,
	expectRingPainted,
	publishPackage,
} from "./support";

// 全屏编排画布：画布与检查器。

test("画布壳层：240 侧栏、8px 外留白、56 顶栏、1654×1006 画布凹槽，控件在顶栏与凹槽里，打开时适配视图并避开控件，窗口变化时重新适配", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	const nav = page.getByRole("navigation", { name: "主导航" });
	await expect(nav).toBeVisible();
	// 方向 A · Inset Recessed Workspace（docs/DESIGN-SYSTEM.md §3.4）：1920×1080 下侧栏 240、8px 外留白里的主画板 1664 宽
	// （1px 描边内 1654），顶部 56 高融合顶栏，凹槽从 (257, 8+1+56) 起、高 1064−2−56=1006。
	expect(Math.round((await box(page.getByRole("complementary", { name: "侧边栏" }))).width)).toBe(
		240,
	);
	const well = await box(page.locator("[data-canvas-well]"));
	expect(Math.round(well.width)).toBe(1654);
	expect(Math.round(well.height)).toBe(1006);
	expect(Math.round(well.x)).toBe(257);
	expect(Math.round(well.y)).toBe(65);
	await expect(page.getByRole("heading", { name: "日终数据处理" })).toBeVisible();
	await expect(page.getByText("v1", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();
	await expect(page.getByRole("group", { name: "模式" })).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).not.toHaveAttribute("data-status");
	await expect(page.getByRole("link", { name: "版本历史" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${id}/versions`,
	);
	await expect(page.getByRole("button", { name: /保存/ })).toBeDisabled();
	await expect(page.getByRole("button", { name: "运行", exact: true })).toBeEnabled();
	for (const tool of ["指针", "抓手", "缩小", "放大", "适配视图", "小地图", "检查器"]) {
		await expect(dock(page).getByRole("button", { name: tool })).toBeVisible();
	}
	// 小地图默认收起（#820）。
	await expect(page.locator(".react-flow__minimap")).toHaveCount(0);
	await expect(inspector(page)).toBeVisible();

	// 所有节点都在视口里，且不被顶部控件组、工具条和检查器挡住。
	const expectNodesInFreeArea = async () => {
		const panel = await box(inspector(page));
		const toolbar = await box(dock(page));
		const viewport = page.viewportSize() ?? { width: 0, height: 0 };
		for (const nodeId of ["entry", "fetch", "dispatch", "ping", "sub_entry", "sub_ping"]) {
			const b = await box(nodeCard(page, nodeId));
			expect(b.x).toBeGreaterThan(0);
			expect(b.y).toBeGreaterThan(54);
			expect(b.x + b.width).toBeLessThan(panel.x);
			expect(b.y + b.height).toBeLessThan(Math.min(toolbar.y, viewport.height));
		}
	};
	await expectNodesInFreeArea();

	await page.setViewportSize({ width: 1280, height: 760 });
	await expect
		.poll(async () => (await box(nodeCard(page, "sub_ping"))).x)
		.toBeLessThan((await box(inspector(page))).x - (await box(nodeCard(page, "sub_ping"))).width);
	await expectNodesInFreeArea();

	// 小地图按 M 打开、再按收起；检查器可以收起。
	await page.keyboard.press("m");
	await expect(page.locator(".react-flow__minimap")).toBeVisible();
	await page.keyboard.press("m");
	await expect(page.locator(".react-flow__minimap")).toHaveCount(0);
	await page.keyboard.press("i");
	await expect(inspector(page)).toHaveCount(0);
	await dock(page).getByRole("button", { name: "检查器" }).click();
	await expect(inspector(page)).toBeVisible();
	await inspector(page).getByRole("button", { name: "收起检查器" }).click();
	await expect(inspector(page)).toHaveCount(0);
});

test("选中是中性高亮，相连的连线是静态虚线；端口常显：已连接实心，链尾虚线", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	await nodeCard(page, "fetch").click();
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "true");
	// 选中：primary 1.5px 描边 + --shadow-sel（4px 光晕、24px -6px 选中光）；卡片自己的描边不变；
	// 有 150ms 过渡，用会重试的断言等过渡结束。
	await expect(nodeCard(page, "fetch")).toHaveCSS("border-top-color", "rgb(124, 140, 255)");
	// 选中描边宽度用 --sw-select（1.5px）；Chromium 的 border-width 用值是整数像素，1.5px 取整到 1px，所以核对 token 本身。
	expect(
		await nodeCard(page, "fetch").evaluate((el) =>
			getComputedStyle(el).getPropertyValue("--sw-select").trim(),
		),
	).toBe("1.5px");
	await expect(nodeCard(page, "fetch")).toHaveCSS(
		"box-shadow",
		/rgba\(154, 167, 255, 0\.22\) 0px 0px 0px 4px, rgb\(124, 140, 255\) 0px 0px 24px -6px$/,
	);

	const highlighted = page.locator('[data-edge][data-highlighted="true"]');
	await expect(highlighted).toHaveCount(2);
	await expect(page.locator('[data-edge="chain:entry->fetch"]')).toHaveAttribute(
		"data-highlighted",
		"true",
	);
	await expect(page.locator('[data-edge="chain:dispatch->ping"]')).toHaveAttribute(
		"data-highlighted",
		"false",
	);
	// 选中的连线是静态的 accent 虚线，不流动（只有运行中的连线流动）。
	const selectedEdge = await highlighted.first().evaluate((el) => {
		const s = getComputedStyle(el);
		return { animation: s.animationName, dash: s.strokeDasharray };
	});
	expect(selectedEdge.animation).toBe("none");
	expect(selectedEdge.dash).toMatch(/^6px[, ]+5px$/);

	const port = (nodeId: string, type: "source" | "target", handle = "chain") =>
		nodeCard(page, nodeId).locator(`.react-flow__handle[data-handleid="${handle}"].${type}`);
	await expect(port("fetch", "target")).toHaveAttribute("data-state", "connected");
	await expect(port("fetch", "source")).toHaveAttribute("data-state", "connected");
	// 链尾：可以从这里拖线连到另一个节点。
	await expect(port("ping", "source")).toHaveAttribute("data-state", "open");
	await expect(port("sub_ping", "source")).toHaveAttribute("data-state", "open");
	expect(await port("ping", "source").evaluate((el) => getComputedStyle(el).borderStyle)).toBe(
		"dashed",
	);
	await expect(port("dispatch", "source", "dispatch")).toHaveAttribute("data-state", "connected");
});

test("连续快速点击缩放按钮时每次都生效：上一次的动画没结束，下一次从它的目标继续缩放", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const before = await zoomLevel(page);
	// 同一个事件循环里连点：前一次 150 ms 的动画都还没开始推进。
	const clickTimes = (label: string, times: number) =>
		dock(page)
			.getByRole("button", { name: label })
			.evaluate((button, n) => {
				for (let i = 0; i < n; i++) (button as HTMLButtonElement).click();
			}, times);

	await clickTimes("缩小", 2);
	await expect.poll(() => zoomLevel(page)).toBe(Math.round(before / 1.2 / 1.2));
	await clickTimes("缩小", 12);
	await expect.poll(() => zoomLevel(page)).toBe(30);
	await clickTimes("放大", 2);
	await expect.poll(() => zoomLevel(page)).toBe(Math.round(30 * 1.2 * 1.2));
});

test("语义缩放：缩小后卡片只留关键信息，屏幕上的文字不小于 11px；缩放有下限", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const smallestText = () =>
		page.locator(".react-flow").evaluate((root) => {
			let min = Number.POSITIVE_INFINITY;
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
			for (let n = walker.nextNode(); n; n = walker.nextNode()) {
				const el = n.parentElement;
				if (!el || !n.textContent?.trim() || el.closest(".react-flow__minimap")) continue;
				const rect = el.getBoundingClientRect();
				if (rect.width === 0 || getComputedStyle(el).display === "none") continue;
				// 屏幕字号 = 字号 × 所在视口的缩放比例
				const zoom = Number(
					getComputedStyle(el.closest("[data-lod]") as Element).getPropertyValue("--canvas-zoom"),
				);
				min = Math.min(min, Number.parseFloat(getComputedStyle(el).fontSize) * zoom);
			}
			return min;
		});

	const secondLine = nodeCard(page, "fetch").locator("[data-node-subtitle]");
	// 凹槽比整窗小，打开时的适配缩放低于 LOD 阈值（0.65），细节收起；先放大到不再只留关键信息。
	while ((await page.locator("[data-lod]").getAttribute("data-lod")) === "true") {
		await dock(page).getByRole("button", { name: "放大" }).click();
	}
	await expect(secondLine).toBeVisible();
	expect(await smallestText()).toBeGreaterThanOrEqual(10.99);

	for (let i = 0; i < 12; i++) await dock(page).getByRole("button", { name: "缩小" }).click();
	await expect.poll(() => zoomLevel(page)).toBe(30);
	await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
	await expect(secondLine).toBeHidden();
	await expect(nodeCard(page, "fetch").getByText("HTTP 检查")).toBeVisible();
	await expect(page.getByRole("region", { name: "子流程 sub_entry" })).toContainText("sub_entry");
	expect(await smallestText()).toBeGreaterThanOrEqual(10.99);

	await page.keyboard.press("0");
	await expect.poll(() => zoomLevel(page)).toBeGreaterThan(30);
});

async function tabUntil(page: Page, target: Locator, limit = 40) {
	for (let presses = 1; presses <= limit; presses++) {
		await page.keyboard.press("Tab");
		if (await target.evaluate((el) => el === document.activeElement)) return presses;
	}
	throw new Error(`按了 ${limit} 次 Tab 还没到`);
}

test("Tab 顺序：先经过顶栏再进入画布，画布只有画布区域一个停靠点，节点不在 Tab 顺序里", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const canvas = page.getByRole("region", { name: /^编排画布/ });

	// 侧栏在画布前面（#1402 切片 3 起画布套上壳层）：主导航的停靠点先走一遍（7 项，含飞书机器人），
	// 底部管理区多了「项目令牌」（#1411 方案 A），再加上其余侧栏入口，再到顶栏的
	// 「运行」（返回、检查状态、两个模式按钮、版本历史、运行；保存不可用时跳过）是第 20 个停靠点。
	expect(await tabUntil(page, page.getByRole("button", { name: "运行", exact: true }))).toBe(20);
	await page.keyboard.press("Tab");
	await expectFocusVisible(canvas);
	// 画布区域铺满凹槽，焦点环在内侧的 2px：要画在 React Flow 与凹槽里的控件上面才看得见。
	const region = await box(canvas);
	await expectRingPainted(page, { x: region.x + 1, y: region.y + region.height / 2 });
	await expectRingPainted(page, {
		x: region.x + region.width / 2,
		y: region.y + region.height - 2,
	});
	await page.keyboard.press("Tab");
	await expect(dock(page).getByRole("button", { name: "添加节点" })).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await expectFocusVisible(canvas);

	await page.keyboard.press("ArrowRight");
	await expectFocusVisible(nodeCard(page, "entry"));
	await expect(nodeCard(page, "entry")).toHaveAccessibleName("节点 entry，入口");
	await page.keyboard.press("ArrowRight");
	await expectFocusVisible(nodeCard(page, "fetch"));
	await expect(nodeCard(page, "fetch")).toHaveAccessibleName("节点 fetch，HTTP 检查");
	await expect(nodeCard(page, "sub_entry")).toHaveAccessibleName("节点 sub_entry，子流程入口");
	await expect(page.getByRole("img", { name: "调度连线：从 dispatch 到 sub_entry" })).toHaveCount(
		1,
	);

	await page.keyboard.press("Shift+F10");
	// 菜单出现后 Base UI 才把焦点移进菜单：等焦点到位再按键，否则 Esc 会落在节点上。
	await expect(nodeMenu(page)).toBeFocused();
	await page.keyboard.press("Escape");
	await expectFocusVisible(nodeCard(page, "fetch"));
	await page.keyboard.press("Escape");
	await expectFocusVisible(canvas);
	await page.keyboard.press("Tab");
	await expect(dock(page).getByRole("button", { name: "添加节点" })).toBeFocused();
});

test("键盘浏览：方向键沿链切换，↓ / ↑ 进出子流程，Enter 到检查器，Esc 取消选中；方向键不移动节点", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const selected = page.locator('[data-node-id][aria-pressed="true"]');
	const before = await box(nodeCard(page, "fetch"));

	await page.keyboard.press("ArrowRight");
	await expect(selected).toHaveAttribute("data-node-id", "entry");
	await page.keyboard.press("ArrowRight");
	await expect(selected).toHaveAttribute("data-node-id", "fetch");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(inspector(page).getByRole("heading", { name: "HTTP 检查" })).toBeVisible();
	expect(await box(nodeCard(page, "fetch"))).toEqual(before);

	await page.keyboard.press("ArrowRight");
	await expect(selected).toHaveAttribute("data-node-id", "dispatch");
	await page.keyboard.press("ArrowDown");
	await expect(selected).toHaveAttribute("data-node-id", "sub_entry");
	await page.keyboard.press("ArrowRight");
	await expect(selected).toHaveAttribute("data-node-id", "sub_ping");
	await page.keyboard.press("ArrowRight");
	await expect(selected).toHaveAttribute("data-node-id", "sub_ping");
	await page.keyboard.press("ArrowUp");
	await expect(selected).toHaveAttribute("data-node-id", "dispatch");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	await expect(selected).toHaveAttribute("data-node-id", "fetch");

	// Enter：焦点移到检查器的第一个字段；Esc：回到画布上的节点；再按 Esc 取消选中。
	await page.keyboard.press("Enter");
	await expect(inspector(page).getByRole("combobox", { name: "输入 url" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expectFocusVisible(nodeCard(page, "fetch"));
	await page.keyboard.press("Escape");
	await expect(selected).toHaveCount(0);
	// 取消选中后焦点留在画布上，焦点环可见。
	await expectFocusVisible(page.getByRole("region", { name: /^编排画布/ }));
	await expect(inspector(page).getByRole("heading", { name: "场景设置" })).toBeVisible();
	expect(await box(nodeCard(page, "fetch"))).toEqual(before);
});

test("异步任务参数映射、入口参数默认值用同一种输入框；secret 参数没有默认值输入框，改填引用的密钥名", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await page.goto(`/orchestrations/${id}`);
	await expect(nodeCard(page, "dispatch")).toBeVisible();
	const panel = inspector(page);
	const list = panel.getByRole("listbox", { name: "可引用的值" });

	// 异步任务节点的参数映射：已有的引用高亮；输入 $ 补全，「插入引用」插在光标处。
	await nodeCard(page, "dispatch").click();
	const date = panel.getByRole("combobox", { name: "子流程参数 date" });
	await expect(date).toHaveText("${{ params.biz_date }}");
	await expect(date.locator("[data-reference]")).toHaveCount(1);
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);
	await date.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.type("-$api");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(date).toHaveText("${{ params.biz_date }}-${{ params.api_token }}");
	await page.keyboard.press("Backspace");
	await panel.getByRole("button", { name: "在 date 中插入引用" }).click();
	await page.keyboard.press("Enter");
	await expect(date).toHaveText("${{ params.biz_date }}-${{ params.biz_date }}");
	await expect(panel.getByRole("button", { name: "放大编辑 date" })).toBeVisible();

	// 入口参数默认值：同一种输入框，但默认值是字面量，不弹补全、不高亮；secret 参数没有默认值输入框，填引用的项目密钥名。
	await nodeCard(page, "entry").click();
	const bizDate = panel.getByRole("group", { name: "参数 biz_date" });
	const fallback = bizDate.getByRole("combobox", { name: "默认值" });
	await fallback.click();
	await page.keyboard.type("$b");
	await expect(list).toHaveCount(0);
	await fallback.fill("${{ params.x }}\n第二行");
	await expect(fallback.locator("[data-reference]")).toHaveCount(0);
	await expect(fallback.locator(".cm-line")).toHaveCount(2);
	await expect(bizDate.getByRole("button", { name: "放大编辑 biz_date" })).toBeVisible();
	const token = panel.getByRole("group", { name: "参数 api_token" });
	// secret 参数没有默认值输入框：填的是默认值引用的项目密钥名（下一个用例）。
	await expect(token.getByLabel("默认值引用的项目密钥")).toHaveValue("");
	await expect(token.getByLabel("默认值", { exact: true })).toHaveCount(0);
	await expect(token.locator('[data-slot="reference-editor"]')).toHaveCount(0);
	await expect(token.getByRole("button", { name: /放大编辑/ })).toHaveCount(0);
	// 数字和 JSON 默认值照常解析：不合法时阻止保存。
	await bizDate.getByLabel("参数类型").selectOption("number");
	const numeric = bizDate.getByRole("combobox", { name: "默认值" });
	await numeric.fill("abc");
	await numeric.blur();
	await expect(bizDate.getByText("需要数字")).toBeVisible();
	await numeric.fill("7");
	await expect(bizDate.getByText("需要数字")).toHaveCount(0);
	await bizDate.getByLabel("参数类型").selectOption("string");
	await bizDate.getByRole("combobox", { name: "默认值" }).fill("2026-01-02");

	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const nodes = (await headOf(controlPlane, id)).document.nodes as unknown as Record<
		string,
		unknown
	>[];
	expect(nodes.find((n) => n.id === "dispatch")?.params).toEqual({
		date: "${{ params.biz_date }}-${{ params.biz_date }}",
	});
	expect(nodes.find((n) => n.id === "entry")?.params).toMatchObject([
		{ name: "biz_date", type: "string", default: "2026-01-02" },
		{ name: "api_token", secret: true },
	]);
});

test("放大编辑：等宽的大弹窗里有补全和高亮，锁定焦点，Esc 先关补全再关弹窗；修改进入撤销历史和本地草稿", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	const url = panel.getByRole("combobox", { name: "输入 url" });
	const open = panel.getByRole("button", { name: "放大编辑 url" });
	// 数字参数没有放大编辑。
	await expect(panel.getByRole("button", { name: "放大编辑 expect" })).toHaveCount(0);
	const small = await box(url);

	await open.click();
	const dialog = page.getByRole("dialog", { name: "编辑 url" });
	const big = dialog.getByRole("combobox", { name: "输入 url（放大编辑）" });
	const list = dialog.getByRole("listbox", { name: "可引用的值" });
	// 打开时焦点在弹窗的输入框里，内容与检查器里的相同；等宽字体，比检查器里的输入框大得多。
	await expect(big).toBeFocused();
	await expect(big).toHaveText("https://example.test/snap");
	await expect(big).toHaveCSS("font-family", /Geist Mono/);
	expect((await box(big)).width).toBeGreaterThan(3 * small.width);
	expect((await box(big)).height).toBeGreaterThan(300);

	// 弹窗里输入：多行、$ 补全、引用高亮；检查器里的值同步。
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("date=$biz");
	await expect(list.getByRole("option")).toHaveText([/params\.biz_date/]);
	// 补全打开时 Esc 只关掉补全，弹窗还在。
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	await expect(dialog).toBeVisible();
	await expect(big).toBeFocused();
	await page.keyboard.type("_");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(big.locator(".cm-line")).toHaveText([
		"https://example.test/snap",
		"date=${{ params.biz_date }}",
	]);
	await expect(big.locator("[data-reference]")).toHaveText(["${{ params.biz_date }}"]);
	// 弹窗里的「插入引用」。
	await dialog.getByRole("button", { name: "在 url 中插入引用" }).click();
	await list.getByRole("option", { name: /params\.api_token/ }).click();
	await expect(big.locator("[data-reference]")).toHaveCount(2);

	// 锁定焦点：Tab 在弹窗里循环，不会跑到背后的检查器和画布。
	for (let i = 0; i < 6; i++) {
		await page.keyboard.press("Tab");
		// 走到末尾时焦点先落在弹窗的哨兵元素上，随即回到弹窗里的第一个控件。
		await expect
			.poll(() =>
				page.evaluate(
					() => document.activeElement?.closest('[data-slot="dialog-content"]') !== null,
				),
			)
			.toBe(true);
	}
	// 一圈之后回到输入框。
	await expect(dialog.locator(":focus")).toHaveCount(1);

	// Esc 关闭弹窗，焦点回到「放大编辑」按钮；检查器还开着，值已同步。
	await big.click();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(open).toBeFocused();
	await expect(url.locator(".cm-line")).toHaveText([
		"https://example.test/snap",
		"date=${{ params.biz_date }}${{ params.api_token }}",
	]);
	await expect(page.getByText("有未保存的修改")).toBeVisible();

	// 本地草稿：刷新后还在。
	await expect
		.poll(() => draftNode(page, id, "fetch"))
		.toMatchObject({
			inputs: {
				url: "https://example.test/snap\ndate=${{ params.biz_date }}${{ params.api_token }}",
			},
		});
	await page.reload();
	await nodeCard(page, "fetch").click();
	await expect(url.locator("[data-reference]")).toHaveCount(2);

	// 撤销历史：弹窗里的修改可以在画布上撤销。
	await open.click();
	await expect(big).toBeFocused();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("echo zoomed");
	await dialog.getByRole("button", { name: "完成" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(url).toHaveText("echo zoomed");
	const undo = dock(page).getByRole("button", { name: "撤销" });
	await undo.click();
	await expect(url.locator("[data-reference]")).toHaveCount(2);
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(url).toHaveText("echo zoomed");

	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(
		(await headOf(controlPlane, id)).document.nodes.find((n) => n.id === "fetch")?.inputs,
	).toEqual({ url: "echo zoomed" });
});

test("放大编辑 JSON 字段：写了一半的 JSON 在弹窗里提示，不写进文档；改对后生效", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { nodes: typedNodes });
	const id = await createScenario(controlPlane, "各种类型的参数", typedDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "typed").click();
	const panel = inspector(page);
	await panel.getByRole("button", { name: "放大编辑 options" }).click();
	const dialog = page.getByRole("dialog", { name: "编辑 options" });
	const big = dialog.getByRole("combobox", { name: "输入 options（放大编辑）" });
	await expect(big.locator(".cm-line")).toHaveText(["{", '"retries": 2', "}"]);
	await big.fill('{"retries": 3,');
	await big.blur();
	await expect(dialog.getByText("不是合法的 JSON")).toBeVisible();
	await expect(page.getByText("1 处字段错误")).toBeVisible();
	await big.focus();
	await page.keyboard.type(' "host": "${{ params.n }}"}');
	await expect(dialog.getByText("不是合法的 JSON")).toHaveCount(0);
	await expect(big.locator("[data-reference]")).toHaveText(["${{ params.n }}"]);
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(panel.getByRole("combobox", { name: "输入 options" })).toHaveText(
		'{"retries": 3, "host": "${{ params.n }}"}',
	);
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(
		(await headOf(controlPlane, id)).document.nodes.find((n) => n.id === "typed")?.inputs,
	).toMatchObject({ options: { retries: 3, host: "${{ params.n }}" } });
});

test("检查器：字符串输入框随内容增高，最多 8 行；无效的引用在字段下警告；清空就是不填", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	const url = panel.getByRole("combobox", { name: "输入 url" });
	const frame = panel.locator('[data-slot="reference-editor"]').filter({
		has: page.getByRole("combobox", { name: "输入 url" }),
	});
	const height = async () => (await box(frame)).height;
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo ${i}`).join("\n");

	const one = await height();
	await url.fill(lines(3));
	const three = await height();
	expect(three).toBeGreaterThan(one);
	await url.fill(lines(8));
	const eight = await height();
	expect(eight).toBeGreaterThan(three);
	// 超过 8 行不再增高，在输入框内部滚动。
	await url.fill(lines(20));
	await expect.poll(height).toBe(eight);
	// 一行很长的命令自动换行，也会增高。
	await url.fill("curl ".repeat(40));
	await expect.poll(height).toBeGreaterThan(one);

	// 引用了不存在的节点：字段下显示静态检查的警告，不阻止保存。
	await url.fill("${{ nodes.nope.outputs.x }}");
	await expect(panel.getByText("引用了不存在的节点 nope")).toBeVisible();
	await expect(url).toHaveAttribute("aria-invalid", "true");
	await expect(page.getByRole("button", { name: /保存/ })).toBeEnabled();

	// 修改进入本地草稿：刷新后还在。
	await expect
		.poll(() => draftNode(page, id, "fetch"))
		.toMatchObject({ inputs: { url: "${{ nodes.nope.outputs.x }}" } });
	await page.reload();
	await nodeCard(page, "fetch").click();
	await expect(url).toHaveText("${{ nodes.nope.outputs.x }}");
	await expect(panel.getByText("引用了不存在的节点 nope")).toBeVisible();

	// 清空后这个输入不再写进文档。
	await url.fill("");
	await expect(url).toHaveText("必填");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const head = await headOf(controlPlane, id);
	expect(head.document.nodes.find((n) => n.id === "fetch")?.inputs).toEqual({});
});

test("字段校验失败时不能保存：保存按钮和 Ctrl S 都把焦点放到出错的字段；改正后可以保存", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	const expectInput = panel.getByRole("textbox", { name: "输入 expect" });
	await expectInput.fill("abc");
	await expectInput.blur();
	await expect(panel.getByText("需要整数")).toBeVisible();
	await expect(expectInput).toHaveAttribute("aria-invalid", "true");
	await expect(page.getByText("1 处字段错误")).toBeVisible();
	await expect(page.getByRole("button", { name: "1 处字段错误" })).toBeVisible();
	await expect(page.getByRole("button", { name: "校验通过" })).toHaveCount(0);
	await page.keyboard.press("Control+s");
	await expect(expectInput).toBeFocused();

	// 切换节点后错误仍在（没生效的输入不丢），回来时还显示。
	await nodeCard(page, "entry").click();
	await nodeCard(page, "fetch").click();
	await expect(expectInput).toHaveValue("abc");

	// 执行页的超时也要是正整数；参数名不合法同样阻止保存。
	await panel.getByRole("tab", { name: "执行" }).click();
	await panel.getByLabel("超时", { exact: true }).fill("0");
	await panel.getByLabel("超时", { exact: true }).blur();
	await expect(panel.getByText("需要正整数")).toBeVisible();
	await expect(page.getByText("2 处字段错误")).toBeVisible();
	await panel.getByLabel("超时", { exact: true }).fill("30");
	await panel.getByRole("tab", { name: "参数" }).click();
	await expectInput.fill("404");
	await expect(page.getByText("有未保存的修改")).toBeVisible();
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();

	await nodeCard(page, "entry").click();
	const name = panel.getByRole("textbox", { name: "参数名称" }).first();
	await name.fill("1st");
	await name.blur();
	await expect(panel.getByText("参数名只能包含字母、数字和下划线，不能以数字开头")).toBeVisible();
	// 保存按钮不因校验禁用：点它不保存，焦点到出错的字段。
	await expect(page.getByRole("button", { name: /保存/ })).toBeEnabled();
	await nodeCard(page, "fetch").click();
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(name).toBeFocused();
	await expect(page.getByText("已保存为版本 2")).toHaveCount(0);
	await name.fill("biz_date");

	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const fetch = (await headOf(controlPlane, id)).document.nodes.find((n) => n.id === "fetch");
	expect(fetch).toMatchObject({ inputs: { expect: 404 }, timeout: 30 });
});

test("撤销到已保存的状态：字段、顶栏和节点卡片说的是同一件事；重做回到撤销前", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	const expectInput = panel.getByRole("textbox", { name: "输入 expect" });
	await expect(expectInput).toHaveValue("");

	// 1 和 1. 是合法的整数，写进了文档；1.5 起不是，只留在输入框里。
	await expectInput.click();
	await page.keyboard.type("1.5x");
	await expectInput.blur();
	await expect(expectInput).toHaveValue("1.5x");
	await expect(page.getByRole("button", { name: "1 处字段错误" })).toBeVisible();

	await page.keyboard.press("Control+z");
	await expect(expectInput).toHaveValue("");
	await expect(expectInput).not.toHaveAttribute("aria-invalid");
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	await expect(page.getByText("处字段错误")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();

	await page.keyboard.press("Control+Shift+z");
	await expect(expectInput).toHaveValue("1.5x");
	await expect(page.getByRole("button", { name: "1 处字段错误" })).toBeVisible();
	await expect(panel.getByText("需要整数")).toBeVisible();
});

test("secret 参数的默认值填引用的密钥名：保存后是 secret_ref；取消「secret」需要二次确认，引用随标记去掉", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "entry").click();
	const token = inspector(page).getByRole("group", { name: "参数 api_token" });
	const ref = token.getByLabel("默认值引用的项目密钥");
	await expect(ref).toHaveValue("");
	await expect(ref).toHaveAttribute("placeholder", "默认值引用的项目密钥（可选）");
	await expect(token.getByText("从项目密钥里选，或直接输入")).toBeVisible();
	await expect(token.getByRole("button", { name: "临时显示默认值" })).toHaveCount(0);
	await ref.fill("my-token");

	const secret = token.getByRole("switch", { name: "secret" });
	await secret.click();
	const confirm = page.getByRole("dialog", { name: "取消参数 api_token 的「secret」标记？" });
	await expect(confirm).toContainText("默认值引用的密钥 my-token 会去掉");
	await confirm.getByRole("button", { name: "保留 secret 标记" }).click();
	await expect(confirm).toHaveCount(0);
	await expect(secret).toBeChecked();
	await expect(ref).toHaveValue("my-token");

	await secret.click();
	await confirm.getByRole("button", { name: "取消 secret 标记" }).click();
	await expect(secret).not.toBeChecked();
	// 不再是 secret：换成普通的默认值输入框，引用没有带过来。
	await expect(token.getByRole("combobox", { name: "默认值" })).toHaveText("默认值（可选）");
	await expect(token.getByLabel("默认值引用的项目密钥")).toHaveCount(0);
	await expect(token.locator('input[type="password"]')).toHaveCount(0);
});

test("本地草稿：未保存的修改刷新后还在，保存后清除；Ctrl S 保存", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "sub_ping").click();
	await inspector(page).getByRole("tab", { name: "执行" }).click();
	await inspector(page).getByRole("switch", { name: "always" }).click();
	const zoomPastLod = async () => {
		while ((await page.locator("[data-lod]").getAttribute("data-lod")) === "true") {
			await dock(page).getByRole("button", { name: "放大" }).click();
		}
	};
	await zoomPastLod();
	await revealNodes(page, [nodeCard(page, "sub_ping")]);
	await expect(nodeCard(page, "sub_ping").getByText("always")).toBeVisible();
	await expect(page.getByText("有未保存的修改")).toBeVisible();

	await expect.poll(() => draftNode(page, id, "sub_ping")).toMatchObject({ always: true });
	await page.reload();
	await zoomPastLod();
	await revealNodes(page, [nodeCard(page, "sub_ping")]);
	await expect(nodeCard(page, "sub_ping").getByText("always")).toBeVisible();
	await expect(page.getByText("有未保存的修改")).toBeVisible();

	await nodeCard(page, "sub_ping").click();
	await inspector(page).getByRole("combobox", { name: "输入 host" }).focus();
	await page.keyboard.press("Control+s"); // 焦点在输入框里也能保存
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	await page.reload();
	await zoomPastLod();
	await revealNodes(page, [nodeCard(page, "sub_ping")]);
	await expect(nodeCard(page, "sub_ping").getByText("always")).toBeVisible();
	await expect(page.getByText("v2", { exact: true })).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
});
