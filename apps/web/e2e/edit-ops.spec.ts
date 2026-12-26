import { LAYOUT_COLUMN, NODE_SIZE, SUBFLOW_INDENT, SUBFLOW_TOP_GAP } from "@sfly/orchestration";
import {
	addMenu,
	blankPoint,
	createEditorScenario,
	dock,
	edge,
	editorDocument,
	headOf,
	inspector,
	nodeCard,
	nodePosition,
	openEditor,
	paneMenu,
	switchMode,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario, expectFocusVisible, overlap, publishPackage } from "./support";

// 编排画布的编辑操作（#39）：添加节点、撤销 / 重做、整理布局。

const existing = ["entry", "fetch", "dispatch", "ping", "sub_entry", "sub_ping"];

test("工具条「＋」：可搜索的菜单，没选中节点时新节点接在主链的链尾、选中节点时接在它后面；子流程入口不接在链上，落在视口中心，与已有节点重叠时错开，没有调度只警告，可以保存", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	// 没选中节点：接在主链的链尾 ping 之后。
	await dock(page).getByRole("button", { name: "添加节点" }).click();
	const menu = addMenu(page);
	await expect(menu).toBeVisible();
	await expect(menu.getByRole("group", { name: "内置" })).toBeVisible();
	await expect(menu.getByRole("group", { name: "demo-checks @1.2.0" })).toBeVisible();
	await expect(menu.getByText("新节点接在 ping 之后")).toBeVisible();
	await expect(menu.getByRole("combobox", { name: "搜索节点类型" })).toBeFocused();

	// 子流程入口不接在链上：填写名称后落在视口中心，不连线。
	await menu.getByRole("option", { name: /子流程入口/ }).click();
	const form = menu.getByRole("form", { name: "新建子流程" });
	await expect(form.getByText(/^子流程入口不接在链上/)).toBeVisible();
	await form.getByRole("textbox", { name: "子流程名称" }).fill("甲");
	await form.getByRole("button", { name: "新建子流程" }).click();
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "subflow_1")).toBeVisible();
	await expect(nodeCard(page, "subflow_1")).toHaveAttribute("aria-pressed", "true");
	await expect(nodeCard(page, "subflow_1")).toBeFocused();
	await expect(page.locator('[data-edge*="subflow_1"]')).toHaveCount(0);
	await expect(page.locator("[data-edge]")).toHaveCount(5);

	// 落在视口中心附近（检查器、顶栏之外的区域），不压住已有节点。
	const added = await box(nodeCard(page, "subflow_1"));
	const inspectorBox = await box(page.getByRole("complementary", { name: "检查器" }));
	expect(Math.abs(added.x + added.width / 2 - inspectorBox.x / 2)).toBeLessThan(300);
	expect(Math.abs(added.y + added.height / 2 - 450)).toBeLessThan(300);
	for (const other of existing) {
		expect(overlap(added, await box(nodeCard(page, other))), other).toBe(false);
	}

	// 再加一个：落点被上一个占了，往右下错开。
	const first = await nodePosition(page, "subflow_1");
	await page.keyboard.press("/");
	await addMenu(page)
		.getByRole("option", { name: /子流程入口/ })
		.first()
		.click();
	await addMenu(page).getByRole("textbox", { name: "子流程名称" }).fill("乙");
	await page.keyboard.press("Enter");
	await expect(nodeCard(page, "subflow_2")).toBeVisible();
	const second = await nodePosition(page, "subflow_2");
	if (!first || !second) throw new Error("没有节点位置");
	expect(second.x).toBeGreaterThan(first.x);
	expect(second.y).toBeGreaterThan(first.y);
	const [a, b] = [await box(nodeCard(page, "subflow_1")), await box(nodeCard(page, "subflow_2"))];
	expect(overlap(a, b)).toBe(false);
	await expect(page.locator("[data-edge]")).toHaveCount(5);

	// 选中子流程里的 sub_entry 再点「＋」：新节点插在它和 sub_ping 之间。
	await nodeCard(page, "sub_entry").click();
	await dock(page).getByRole("button", { name: "添加节点" }).click();
	await expect(menu.getByText("新节点插在 sub_entry 和 sub_ping 之间")).toBeVisible();
	await menu.getByRole("combobox", { name: "搜索节点类型" }).fill("HTTP");
	await expect(menu.getByRole("option")).toHaveCount(1);
	await menu.getByRole("option", { name: /HTTP 检查/ }).click();
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "http_check_1")).toBeFocused();
	await expect(edge(page, "chain:sub_entry->http_check_1")).toHaveCount(1);
	await expect(edge(page, "chain:http_check_1->sub_ping")).toHaveCount(1);
	await expect(page.locator("[data-edge]")).toHaveCount(6);

	// 没有调度的子流程只产生警告，不阻止保存。
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const saved = (await headOf(controlPlane, id)) as unknown as {
		document: { nodes: { id: string }[]; edges: { from: string; to: string }[] };
	};
	expect(saved.document.nodes.map((n) => n.id).sort()).toEqual(
		[...existing, "subflow_1", "subflow_2", "http_check_1"].sort(),
	);
	expect(saved.document.edges).toHaveLength(6);
});

test("添加节点菜单：最近使用在第一组，最新在前，输入搜索词后消失；刷新后还在，所有场景共用；已锁定的包排在其他包前", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { name: "alpha-tools", version: "0.1.0" });
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const menu = addMenu(page);
	const headings = () => menu.locator("[cmdk-group-heading]").allTextContents();
	const recent = menu.getByRole("group", { name: "最近使用" });

	await page.keyboard.press("/");
	await expect(menu).toBeVisible();
	await expect(recent).toHaveCount(0);
	// 本场景锁定了 demo-checks：它排在按名称靠前的 alpha-tools 前面。
	expect(await headings()).toEqual(["内置", "demo-checks @1.2.0", "alpha-tools @0.1.0"]);
	await menu.getByRole("option", { name: /停止子流程/ }).click();
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "stop_subflow_1")).toBeVisible();

	await page.keyboard.press("/");
	await expect(recent.getByRole("option")).toHaveText([/^停止子流程/]);
	await menu
		.getByRole("group", { name: "demo-checks @1.2.0" })
		.getByRole("option", { name: /HTTP 检查/ })
		.click();
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "http_check_1")).toBeVisible();

	// 鼠标停在上次点过的位置会让列表里被指着的那一项成为选中项，先挪开。
	await page.mouse.move(2, 2);
	await page.keyboard.press("/");
	expect(await headings()).toEqual([
		"最近使用",
		"内置",
		"demo-checks @1.2.0",
		"alpha-tools @0.1.0",
	]);
	await expect(recent.getByRole("option")).toHaveText([
		/^HTTP 检查demo-checks\/http_check$/,
		/^停止子流程/,
	]);
	await expect(recent.getByRole("option").first()).toHaveAttribute("aria-selected", "true");

	const search = menu.getByRole("combobox", { name: "搜索节点类型" });
	await search.fill("HTTP");
	await expect(recent).toHaveCount(0);
	await expect(menu.getByRole("option").first()).toContainText("HTTP 检查");
	await search.fill("");
	await expect(recent.getByRole("option")).toHaveCount(2);

	await recent.getByRole("option", { name: /^停止子流程/ }).click();
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "stop_subflow_2")).toBeVisible();
	await page.keyboard.press("/");
	await expect(recent.getByRole("option")).toHaveText([/^停止子流程/, /^HTTP 检查/]);
	await search.fill("停止");
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await page.keyboard.press("/");
	await expect(search).toHaveValue("");
	await expect(recent.getByRole("option")).toHaveCount(2);
	await page.keyboard.press("Escape");

	await page.reload();
	await expect(nodeCard(page, "sub_ping")).toBeVisible();
	await page.keyboard.press("/");
	await expect(recent.getByRole("option")).toHaveText([/^停止子流程/, /^HTTP 检查/]);
	await page.keyboard.press("Escape");
	const other = await createScenario(controlPlane, "另一个场景", editorDocument);
	await openEditor(page, other);
	await page.keyboard.press("/");
	await expect(recent.getByRole("option")).toHaveText([/^停止子流程/, /^HTTP 检查/]);
	await page.keyboard.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "stop_subflow_1")).toBeVisible();
});

test("最近使用里只留还能添加的项：存的内容不对时当作没有；包里已经没有的节点丢掉", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	const store = (value: string) =>
		page.evaluate((v) => window.localStorage.setItem("sfly.addNode.recent", v), value);
	const recent = () => addMenu(page).getByRole("group", { name: "最近使用" });

	await page.goto("/agents");
	await store('{"not":"a list"}');
	await openEditor(page, id);
	await page.keyboard.press("/");
	await expect(addMenu(page).getByRole("group", { name: "内置" })).toBeVisible();
	await expect(recent()).toHaveCount(0);

	// builtin:timer 是已经删除的内置节点（ADR 0028），旧版本记下的这一项也丢掉。
	await store(
		JSON.stringify([
			"package:demo-checks/removed",
			"builtin:timer",
			"builtin:stop_subflow",
			"package:gone/x",
		]),
	);
	await openEditor(page, id);
	await page.keyboard.press("/");
	await expect(recent().getByRole("option")).toHaveText([/^停止子流程/]);
});

test("空白处右键菜单：各项带注册表里的快捷键，没有「添加节点」（#816）、「粘贴」（#817）；整理布局、撤销、重做", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const BLANK = await blankPoint(page);

	await page.mouse.click(BLANK.x, BLANK.y, { button: "right" });
	const menu = paneMenu(page);
	await expect(menu).toBeVisible();
	await expect(menu.getByRole("menuitem")).toHaveText([
		"整理布局AltShiftF",
		"适配视图0",
		"撤销没有可撤销的修改CtrlZ",
		"重做没有可重做的修改CtrlShiftZ",
	]);
	await expect(menu.getByRole("menuitem", { name: /撤销/ })).toBeDisabled();
	const menuBox = await box(menu);
	expect(Math.abs(menuBox.x - BLANK.x)).toBeLessThan(12);
	// 下面放不下时菜单往上翻：上沿或下沿贴着右键的位置。
	expect(
		Math.min(Math.abs(menuBox.y - BLANK.y), Math.abs(menuBox.y + menuBox.height - BLANK.y)),
	).toBeLessThan(12);

	// 整理布局。
	const original = await nodePosition(page, "sub_entry");
	await menu.getByRole("menuitem", { name: /整理布局/ }).click();
	await expect(menu).toHaveCount(0);
	await expect.poll(() => nodePosition(page, "sub_entry")).not.toEqual(original);
	const tidied = await nodePosition(page, "sub_entry");

	// 菜单里撤销、重做。
	const undoPoint = await blankPoint(page);
	await page.mouse.click(undoPoint.x, undoPoint.y, { button: "right" });
	await paneMenu(page).getByRole("menuitem", { name: /撤销/ }).click();
	await expect.poll(() => nodePosition(page, "sub_entry")).toEqual(original);
	const redoPoint = await blankPoint(page);
	await page.mouse.click(redoPoint.x, redoPoint.y, { button: "right" });
	await expect(paneMenu(page).getByRole("menuitem", { name: /撤销/ })).toBeDisabled();
	await paneMenu(page).getByRole("menuitem", { name: /重做/ }).click();
	await expect.poll(() => nodePosition(page, "sub_entry")).toEqual(tidied);
});

test("空白处右键菜单可用键盘操作：方向键移动、Enter 执行、Esc 关闭后焦点回到画布", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const BLANK = await blankPoint(page);
	const canvas = page.getByRole("region", { name: /^编排画布/ });
	const menu = paneMenu(page);
	const highlighted = menu.locator('[role="menuitem"][data-highlighted]');

	// 菜单出现后 Base UI 才把焦点移进菜单：等焦点到位再按键，否则方向键会落在画布上。
	await page.mouse.click(BLANK.x, BLANK.y, { button: "right" });
	await expect(menu).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(highlighted).toContainText("整理布局");
	await page.keyboard.press("ArrowDown");
	await expect(highlighted).toContainText("适配视图");
	await page.keyboard.press("ArrowUp");
	await expect(highlighted).toContainText("整理布局");
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(canvas).toBeFocused();

	// Enter 执行「适配视图」：先把画布拖走，再用键盘从菜单适配回来；菜单关闭后焦点回到画布。
	const before = await box(nodeCard(page, "entry"));
	await page.mouse.move(BLANK.x, BLANK.y);
	await page.mouse.down();
	await page.mouse.move(BLANK.x + 150, BLANK.y - 60, { steps: 4 });
	await page.mouse.up();
	await expect.poll(async () => (await box(nodeCard(page, "entry"))).x).not.toBe(before.x);
	await page.mouse.click(BLANK.x, BLANK.y, { button: "right" });
	await expect(menu).toBeFocused();
	for (const item of ["整理布局", "适配视图"]) {
		await page.keyboard.press("ArrowDown");
		await expect(highlighted).toContainText(item);
	}
	await page.keyboard.press("Enter");
	await expect(menu).toHaveCount(0);
	await expect(canvas).toBeFocused();
	await expect
		.poll(async () => Math.round((await box(nodeCard(page, "entry"))).x))
		.toBe(Math.round(before.x));
});

test("/ 或工具条「＋」打开节点搜索，Tab 不再打开（#816）；Esc 关闭后焦点回到原处；新节点接在选中的节点后面", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	const addButton = dock(page).getByRole("button", { name: "添加节点" });
	const closeWithEscape = async () => {
		await expect(addMenu(page)).toBeVisible();
		await expect(addMenu(page).getByRole("combobox", { name: "搜索节点类型" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(addMenu(page)).toHaveCount(0);
	};

	// 页面上没有焦点时 Tab 照常进入页面，不打开菜单；用 Tab 走到画布区域上也不打开（键盘用户能进出画布）。
	const canvas = page.getByRole("region", { name: /^编排画布/ });
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	await canvas.focus();
	await expectFocusVisible(canvas);
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(canvas).not.toBeFocused();

	// 用鼠标点过画布空白处：Tab 不打开，/ 打开（没选中节点，接在主链的链尾），Esc 后焦点回到画布。
	const blank = await blankPoint(page);
	await page.mouse.click(blank.x, blank.y);
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	await page.mouse.click(blank.x, blank.y);
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点接在 ping 之后")).toBeVisible();
	await closeWithEscape();
	await expect(canvas).toBeFocused();

	// 焦点在节点卡片上：Tab 不打开；/ 打开，新节点接在这个节点后面，Esc 后焦点回到这张卡片。
	await nodeCard(page, "ping").click();
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	await nodeCard(page, "ping").click();
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点接在 ping 之后")).toBeVisible();
	// 子流程入口不接在链上，照样列出。
	await expect(addMenu(page).getByRole("option", { name: /子流程入口/ })).toHaveCount(1);
	await closeWithEscape();
	await expect(nodeCard(page, "ping")).toBeFocused();

	// 不是链尾的节点：菜单说明新节点插在它和下一个节点之间（node-menu.spec.ts 覆盖插入的结果）。
	await nodeCard(page, "fetch").click();
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点插在 fetch 和 dispatch 之间")).toBeVisible();
	await closeWithEscape();
	await expect(nodeCard(page, "fetch")).toBeFocused();

	// 点工具条按钮打开：同样按选中的节点，Esc 后回到按钮。
	await nodeCard(page, "fetch").click();
	await addButton.click();
	await expect(addMenu(page).getByText("新节点插在 fetch 和 dispatch 之间")).toBeVisible();
	await closeWithEscape();
	await expect(addButton).toBeFocused();

	// 焦点在工具条按钮上时 Tab 照常切换焦点：工具条是一个停靠点，Tab 离开工具条，而不是走到下一个按钮。
	await dock(page).getByRole("button", { name: "指针" }).focus();
	await page.keyboard.press("Tab");
	await expect(addMenu(page)).toHaveCount(0);
	expect(
		await page.evaluate(() => document.activeElement?.closest('[role="toolbar"]') === null),
	).toBe(true);

	// 焦点在链尾节点上按 /：新节点接在它后面，放在它右侧同一行。
	await nodeCard(page, "ping").click();
	await expect(nodeCard(page, "ping")).toBeFocused();
	await page.keyboard.press("/");
	await expect(addMenu(page)).toBeVisible();
	await page.keyboard.type("停止");
	await page.keyboard.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(edge(page, "chain:ping->stop_subflow_1")).toHaveCount(1);
	await expect(nodeCard(page, "stop_subflow_1")).toBeFocused();
	expect(await nodePosition(page, "stop_subflow_1")).toEqual({ x: 900 + LAYOUT_COLUMN, y: 0 });

	// 子流程的链尾同理。
	await nodeCard(page, "sub_ping").click();
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点接在 sub_ping 之后")).toBeVisible();
	await addMenu(page)
		.getByRole("option", { name: /HTTP 检查/ })
		.click();
	await expect(edge(page, "chain:sub_ping->http_check_1")).toHaveCount(1);
	await expect(page.getByText("有未保存的修改", { exact: true })).toBeVisible();
});

test("按 / 后立即输入并回车：渲染帧来得晚时输入也不丢，选中过滤后的节点（#123）", async ({
	page,
	controlPlane,
}) => {
	// 模拟机器繁忙时渲染帧来得晚：requestAnimationFrame 的回调推迟 300ms 执行。
	// 搜索框若等下一帧才拿到焦点，这段时间里输入的字会落在节点卡片上丢掉，回车选中的是过滤前的第一项。
	await page.addInitScript(() => {
		const raf = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (callback) =>
			raf((time) => setTimeout(() => callback(time), 300)) as number;
	});
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	await nodeCard(page, "fetch").click();
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("/");
	await page.keyboard.type("停止");
	await page.keyboard.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "stop_subflow_1")).toBeVisible();
	await expect(nodeCard(page, "async_1")).toHaveCount(0);
});

test("撤销 / 重做：删除节点（连带连线）、移动、参数修改都可以撤销", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const undo = dock(page).getByRole("button", { name: "撤销" });
	const redo = dock(page).getByRole("button", { name: "重做" });
	await expect(undo).toBeDisabled();
	await expect(redo).toBeDisabled();

	// Delete 删除节点，Ctrl Z 恢复节点和连线，Ctrl Shift Z 再删掉。
	await nodeCard(page, "fetch").click();
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await expect(edge(page, "chain:entry->fetch")).toHaveCount(0);
	await expect(edge(page, "chain:fetch->dispatch")).toHaveCount(0);
	await page.keyboard.press("Control+z");
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await expect(edge(page, "chain:entry->fetch")).toHaveCount(1);
	await expect(edge(page, "chain:fetch->dispatch")).toHaveCount(1);
	await expect(redo).toBeEnabled();
	await page.keyboard.press("Control+Shift+z");
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await page.keyboard.press("Control+z");
	await expect(nodeCard(page, "fetch")).toBeVisible();

	// 移动节点。
	const before = await nodePosition(page, "ping");
	const card = await box(nodeCard(page, "ping"));
	const [grabX, grabY] = [card.x + card.width / 2, card.y + card.height / 2];
	await page.mouse.move(grabX, grabY);
	await page.mouse.down();
	await page.mouse.move(grabX + 40, grabY + 40, { steps: 5 });
	await page.mouse.up();
	await expect.poll(() => nodePosition(page, "ping")).not.toEqual(before);
	await undo.click();
	await expect.poll(() => nodePosition(page, "ping")).toEqual(before);

	// 参数修改：连续输入算一步。
	await nodeCard(page, "fetch").click();
	const url = page
		.getByRole("complementary", { name: "检查器" })
		.getByRole("combobox", { name: "输入 url" });
	await url.fill("https://example.test/a");
	await url.pressSequentially("bc");
	await expect(url).toHaveText("https://example.test/abc");
	// 焦点在输入框里时 Ctrl Z 是输入框自己的撤销，用工具条按钮撤销画布上的修改。
	await undo.click();
	await expect(url).toHaveText("https://example.test/snap");
	await redo.click();
	await expect(url).toHaveText("https://example.test/abc");

	// 撤销到底就和已保存的版本一样。
	await undo.click();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	await expect(undo).toBeDisabled();
	expect((await headOf(controlPlane, id)).number).toBe(1);
});

test("整理布局（Alt Shift F）：主链在上、子流程放在下方区域；可以撤销", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const original = await nodePosition(page, "sub_entry");

	await page.keyboard.press("Alt+Shift+F");
	await expect(page.getByText("已整理布局")).toBeVisible();
	// dispatch 在主链第 3 位（x = 2 × LAYOUT_COLUMN），子流程从它右下方开始。
	await expect.poll(() => nodePosition(page, "dispatch")).toEqual({ x: 2 * LAYOUT_COLUMN, y: 0 });
	expect(await nodePosition(page, "sub_entry")).toEqual({
		x: 2 * LAYOUT_COLUMN + SUBFLOW_INDENT,
		y: NODE_SIZE.height + SUBFLOW_TOP_GAP,
	});
	expect(await nodePosition(page, "sub_ping")).toEqual({
		x: 2 * LAYOUT_COLUMN + SUBFLOW_INDENT + LAYOUT_COLUMN,
		y: NODE_SIZE.height + SUBFLOW_TOP_GAP,
	});

	await page.keyboard.press("Control+z");
	await expect.poll(() => nodePosition(page, "sub_entry")).toEqual(original);

	await dock(page).getByRole("button", { name: "整理布局" }).click();
	await expect
		.poll(() => nodePosition(page, "sub_entry"))
		.toEqual({ x: 2 * LAYOUT_COLUMN + SUBFLOW_INDENT, y: NODE_SIZE.height + SUBFLOW_TOP_GAP });
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect.poll(() => nodePosition(page, "sub_entry")).toEqual(original);
});

test("通过 API 创建、缺少布局的场景打开时用整理布局得到初始布局", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	const main = ["a", "b", "c", "d", "e"];
	const id = await createScenario(controlPlane, "没有布局", {
		default_agent: "agent-linux",
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			...main.map((n) => ({ id: n, kind: "package", package: "demo-checks", node: "ping" })),
		],
		edges: ["entry", ...main].slice(1).map((to, i) => ({
			from: i === 0 ? "entry" : main[i - 1],
			to,
			kind: "chain",
		})),
		packages: { "demo-checks": "1.2.0" },
	});
	await openEditor(page, id, "e");

	// 6 个节点的主链按两行折返：每行 3 个。
	expect(await nodePosition(page, "entry")).toEqual({ x: 0, y: 0 });
	expect(await nodePosition(page, "b")).toEqual({ x: 2 * LAYOUT_COLUMN, y: 0 });
	expect(await nodePosition(page, "c")).toEqual({ x: 0, y: NODE_SIZE.height + 102 });
	expect(await nodePosition(page, "e")).toEqual({
		x: 2 * LAYOUT_COLUMN,
		y: NODE_SIZE.height + 102,
	});
	// 补齐布局不算修改。
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
});

test("Ctrl Enter 打开画布的运行抽屉：输入框里不触发，运行状态模式下不绑定；运行按钮的提示写着键位", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const drawer = page.getByRole("dialog", { name: "运行 · 日终数据处理" });

	await nodeCard(page, "fetch").click();
	await inspector(page).getByRole("textbox").first().focus();
	await page.keyboard.press("Control+Enter");
	await expect(drawer).toHaveCount(0);

	await nodeCard(page, "fetch").click();
	await page.keyboard.press("Control+Enter");
	await expect(drawer.getByRole("list", { name: "触发前检查" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();

	await page.getByRole("button", { name: "运行", exact: true }).hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText("运行CtrlEnter");

	await switchMode(page, "run");
	await page.keyboard.press("Control+Enter");
	await expect(drawer).toHaveCount(0);
});

test("命令面板「当前页面」列出保存和运行；没有修改时选保存会说明；运行状态模式下没有这两项", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const palette = page.getByRole("dialog", { name: "命令面板" });
	const pageGroup = palette.getByRole("group", { name: "当前页面" });

	await page.keyboard.press("Control+k");
	await expect(pageGroup.getByRole("option")).toHaveText([/^保存CtrlS$/, /^运行CtrlEnter$/]);
	await pageGroup.getByRole("option", { name: /^保存/ }).click();
	await expect(palette).toBeHidden();
	await expect(page.getByText("没有未保存的修改")).toBeVisible();

	await page.keyboard.press("Control+k");
	await pageGroup.getByRole("option", { name: /^运行/ }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 日终数据处理" });
	await expect(drawer).toBeVisible();
	// 命令面板关闭之后才归还焦点：等它从页面上消失，再看焦点有没有留在抽屉里。
	await expect(palette).toBeHidden();
	await expect.poll(() => drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Escape");
	// 抽屉的退场动画里焦点还在它的输入框里，等它走完再按 R，免得按键写进输入框。
	await expect(drawer).toHaveCount(0);
	// 抽屉关闭会把焦点还给打开它的命令面板（可能还在退场动画里）；等面板整个卸掉再开新的，免得焦点落回旧的。
	await expect(palette).toHaveCount(0);

	await switchMode(page, "run");
	await page.keyboard.press("Control+k");
	await expect(palette.getByRole("combobox", { name: "命令" })).toBeFocused();
	await expect(pageGroup).toHaveCount(0);
});

test("运行状态下画布只读：工具条不显示添加、撤销 / 重做、整理布局，对应的快捷键不生效；空白处右键菜单只有适配视图", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const BLANK = await blankPoint(page);
	const original = await nodePosition(page, "sub_entry");

	await switchMode(page, "run");
	await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);
	for (const tool of ["添加节点", "撤销", "重做", "整理布局"]) {
		await expect(dock(page).getByRole("button", { name: tool })).toHaveCount(0);
	}
	await page.keyboard.press("Tab");
	await page.keyboard.press("/");
	await expect(addMenu(page)).toHaveCount(0);
	await page.keyboard.press("Alt+Shift+F");
	await expect(page.getByText("已整理布局")).toHaveCount(0);
	expect(await nodePosition(page, "sub_entry")).toEqual(original);

	// 空白处右键菜单只有适配视图。
	await page.mouse.click(BLANK.x, BLANK.y, { button: "right" });
	await expect(paneMenu(page).getByRole("menuitem")).toHaveText(["适配视图0"]);
	await page.keyboard.press("Escape");
	await expect(paneMenu(page)).toHaveCount(0);

	await switchMode(page, "edit");
	await expect(dock(page).getByRole("button", { name: "添加节点" })).toBeVisible();
	await expect(dock(page).getByRole("button", { name: "整理布局" })).toBeVisible();
});
