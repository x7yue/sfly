import type { Page } from "@playwright/test";
import {
	addAfter,
	addMenu,
	clipboard,
	createEditorScenario,
	dock,
	edges,
	headOf,
	nodeCard,
	nodeMenu,
	nodePosition,
	openEditor,
	switchMode,
} from "./editor-support";
import { expect, test } from "./fixtures";

// 节点右键菜单与链上的操作（#184）：复制 ID 与输出引用、断开入线 / 出线、删除后自动接上；加节点接在选中的节点后面（#816）。

const ORIGINAL = [
	"chain:dispatch->ping",
	"chain:entry->fetch",
	"chain:fetch->dispatch",
	"chain:sub_entry->sub_ping",
	"dispatch:dispatch->sub_entry",
];

const openMenu = async (page: Page, id: string) => {
	await nodeCard(page, id).click({ button: "right" });
	await expect(nodeMenu(page)).toBeVisible();
	return nodeMenu(page);
};

test.beforeEach(async ({ context }) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
});

test("节点右键和 Shift+F10 打开同一个菜单，关闭后焦点回到节点；入口节点没有「创建副本」「复制」「删除」，没有连线的方向禁用并说明原因", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	const items = [
		"创建副本CtrlD",
		"复制CtrlC",
		"重命名F2",
		"复制节点 ID",
		"复制输出引用",
		"添加注释框CtrlG",
		"加入注释框没有可以加入的注释框",
		"移出注释框这个节点不在注释框里",
		"断开入线",
		"断开出线",
		"删除节点Delete",
	];
	const menu = await openMenu(page, "fetch");
	await expect(menu.getByRole("menuitem")).toHaveText(items);
	// 右键的节点被选中，菜单出现在鼠标的位置。
	await expect(nodeCard(page, "fetch")).toHaveAttribute("aria-pressed", "true");
	const card = await nodeCard(page, "fetch").boundingBox();
	const at = await menu.boundingBox();
	if (!card || !at) throw new Error("元素不可见");
	expect(Math.abs(at.x - (card.x + card.width / 2))).toBeLessThan(12);
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toBeFocused();

	// 键盘：Shift+F10 打开同样的菜单（贴着节点卡片），方向键移动，Esc 关闭后焦点回到节点。
	await page.keyboard.press("Shift+F10");
	await expect(menu.getByRole("menuitem")).toHaveText(items);
	// 菜单出现后 Base UI 才把焦点移进菜单：等焦点到位再按键，否则按键会落在节点上。
	await expect(menu).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(menu.locator('[role="menuitem"][data-highlighted]')).toContainText("创建副本");
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toBeFocused();
	// 菜单键同理。
	await page.keyboard.press("ContextMenu");
	await expect(menu).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(nodeCard(page, "fetch")).toBeFocused();

	// 入口节点：没有「删除」，没有入线。
	await openMenu(page, "entry");
	await expect(menu.getByRole("menuitem")).toHaveText([
		"重命名F2",
		"复制节点 ID",
		"复制输出引用这个节点没有声明输出",
		"添加注释框CtrlG",
		"加入注释框没有可以加入的注释框",
		"移出注释框这个节点不在注释框里",
		"断开入线这个节点没有入线",
		"断开出线",
	]);
	await expect(menu.getByRole("menuitem", { name: /断开入线/ })).toBeDisabled();
	await expect(menu.getByRole("menuitem", { name: /复制输出引用/ })).toBeDisabled();
	await page.keyboard.press("Escape");

	// 链尾：没有出线。
	await openMenu(page, "ping");
	await expect(menu.getByRole("menuitem", { name: /断开出线/ })).toHaveText(
		"断开出线这个节点没有出线",
	);
	await expect(menu.getByRole("menuitem", { name: /断开出线/ })).toBeDisabled();
	await expect(menu.getByRole("menuitem", { name: /断开入线/ })).toBeEnabled();
});

test("复制节点 ID；「复制输出引用」列出节点类型声明的每个输出，选中后把引用写入剪贴板", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	let menu = await openMenu(page, "fetch");
	await menu.getByRole("menuitem", { name: "复制节点 ID" }).click();
	await expect(page.getByText("已复制节点 ID")).toBeVisible();
	expect(await clipboard(page)).toBe("fetch");

	menu = await openMenu(page, "fetch");
	await menu.getByRole("menuitem", { name: "复制输出引用" }).click();
	const outputs = page.getByRole("menu", { name: "复制输出引用" });
	await expect(outputs.getByRole("menuitem")).toHaveText(["status"]);
	await outputs.getByRole("menuitem", { name: "status" }).click();
	await expect(menu).toHaveCount(0);
	await expect(page.getByText("已复制输出引用")).toBeVisible();
	expect(await clipboard(page)).toBe("${{ nodes.fetch.outputs.status }}");

	// 内置节点的输出同样列出；键盘也能走进子菜单。
	await nodeCard(page, "dispatch").click();
	await page.keyboard.press("Shift+F10");
	await expect(nodeMenu(page)).toBeFocused();
	const highlighted = nodeMenu(page).locator('[role="menuitem"][data-highlighted]');
	for (const item of ["创建副本", "复制", "重命名", "复制节点 ID", "复制输出引用"]) {
		await page.keyboard.press("ArrowDown");
		await expect(highlighted).toContainText(item);
	}
	await page.keyboard.press("ArrowRight");
	await expect(outputs.getByRole("menuitem")).toHaveText(["chain_instance_id"]);
	// 子菜单先出现，焦点稍后才移进去；焦点还在「复制输出引用」上时按 Enter 会把子菜单关掉。
	await expect(outputs.getByRole("menuitem", { name: "chain_instance_id" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(nodeMenu(page)).toHaveCount(0);
	await expect.poll(() => clipboard(page)).toBe("${{ nodes.dispatch.outputs.chain_instance_id }}");
	// 没有改动场景。
	await expect(page.getByText("已保存", { exact: true })).toBeVisible();
});

test("加节点接在选中的节点后面（/、工具条「＋」，#816）：非链尾节点是插入，后面的节点后移不重叠；链尾节点是追加；没选中节点时接在主链的链尾；插入是一步撤销", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	const menu = await addAfter(page, "fetch");
	await expect(menu.getByText("新节点插在 fetch 和 dispatch 之间")).toBeVisible();
	// 子流程入口不接在链上，照样列出（选了它不连线，见 subflow-name.spec.ts）。
	await expect(menu.getByRole("option", { name: /子流程入口/ })).toHaveCount(1);
	// Esc 关闭后焦点回到节点。
	await expect(menu.getByRole("combobox", { name: "搜索节点类型" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(nodeCard(page, "fetch")).toBeFocused();

	// fetch 还选中着：再按 / 加一个停止子流程节点。
	await page.keyboard.press("/");
	await addMenu(page)
		.getByRole("option", { name: /停止子流程/ })
		.click();
	await expect(nodeCard(page, "stop_subflow_1")).toBeFocused();
	await expect
		.poll(() => edges(page))
		.toEqual(
			[
				"chain:dispatch->ping",
				"chain:entry->fetch",
				"chain:fetch->stop_subflow_1",
				"chain:stop_subflow_1->dispatch",
				"chain:sub_entry->sub_ping",
				"dispatch:dispatch->sub_entry",
			].sort(),
		);
	// 新节点占了原来 dispatch 的位置，同一行后面的节点各后移一列；子流程那一行不动。
	expect(await nodePosition(page, "stop_subflow_1")).toEqual({ x: 600, y: 0 });
	expect(await nodePosition(page, "dispatch")).toEqual({ x: 900, y: 0 });
	expect(await nodePosition(page, "ping")).toEqual({ x: 1200, y: 0 });
	expect(await nodePosition(page, "fetch")).toEqual({ x: 300, y: 0 });
	expect(await nodePosition(page, "sub_entry")).toEqual({ x: 780, y: 180 });

	// 一步撤销：节点、连线、位置都回去；重做再来。
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(nodeCard(page, "stop_subflow_1")).toHaveCount(0);
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	expect(await nodePosition(page, "dispatch")).toEqual({ x: 600, y: 0 });
	expect(await nodePosition(page, "ping")).toEqual({ x: 900, y: 0 });
	await expect(dock(page).getByRole("button", { name: "撤销" })).toBeDisabled();
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(nodeCard(page, "stop_subflow_1")).toBeVisible();
	expect(await nodePosition(page, "ping")).toEqual({ x: 1200, y: 0 });

	// 工具条的「＋」同样按选中的节点：选中非链尾的 entry 是插入。
	await nodeCard(page, "entry").click();
	await dock(page).getByRole("button", { name: "添加节点" }).click();
	await expect(addMenu(page).getByText("新节点插在 entry 和 fetch 之间")).toBeVisible();
	await expect(addMenu(page).getByRole("combobox", { name: "搜索节点类型" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(addMenu(page)).toHaveCount(0);

	// 链尾节点：追加。后移后的 ping 可能在检查器下面：用方向键沿链走过去（画布把它移进可见区域），按 / 打开菜单。
	await nodeCard(page, "entry").click();
	await expect(nodeCard(page, "entry")).toBeFocused();
	for (const next of ["fetch", "stop_subflow_1", "dispatch", "ping"]) {
		await page.keyboard.press("ArrowRight");
		await expect(nodeCard(page, next)).toBeFocused();
	}
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点接在 ping 之后")).toBeVisible();
	await addMenu(page)
		.getByRole("option", { name: /HTTP 检查/ })
		.click();
	await expect(page.locator('[data-edge="chain:ping->http_check_1"]')).toHaveCount(1);
	expect(await nodePosition(page, "http_check_1")).toEqual({ x: 1500, y: 0 });

	// 没选中节点（Esc 取消选中）：接在主链的链尾。
	await expect(nodeCard(page, "http_check_1")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.locator('[data-node-id][aria-pressed="true"]')).toHaveCount(0);
	await page.keyboard.press("/");
	await expect(addMenu(page).getByText("新节点接在 http_check_1 之后")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(addMenu(page)).toHaveCount(0);

	// 保存下来的链是 entry → fetch → stop_subflow_1 → dispatch → ping → http_check_1。
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const saved = (await headOf(controlPlane, id)) as unknown as {
		document: { edges: { from: string; to: string; kind: string }[] };
	};
	expect(
		saved.document.edges.filter((e) => e.kind === "chain").map((e) => `${e.from}>${e.to}`),
	).toEqual([
		"entry>fetch",
		"fetch>stop_subflow_1",
		"stop_subflow_1>dispatch",
		"dispatch>ping",
		"sub_entry>sub_ping",
		"ping>http_check_1",
	]);
});

test("删除链中间的节点后前后自动接上：菜单、Delete 键、检查器的删除按钮行为相同，各是一步撤销", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	const undo = dock(page).getByRole("button", { name: "撤销" });
	const bridged = [
		"chain:dispatch->ping",
		"chain:entry->dispatch",
		"chain:sub_entry->sub_ping",
		"dispatch:dispatch->sub_entry",
	];

	// 菜单里删除。
	const menu = await openMenu(page, "fetch");
	await menu.getByRole("menuitem", { name: /删除节点/ }).click();
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await expect.poll(() => edges(page)).toEqual(bridged);
	await undo.click();
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(undo).toBeDisabled();

	// Delete 键。
	await nodeCard(page, "fetch").click();
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await expect.poll(() => edges(page)).toEqual(bridged);
	await page.keyboard.press("Control+z");
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(undo).toBeDisabled();

	// 检查器的删除按钮。
	await nodeCard(page, "fetch").click();
	await page
		.getByRole("complementary", { name: "检查器" })
		.getByRole("button", { name: "删除节点" })
		.click();
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await expect.poll(() => edges(page)).toEqual(bridged);
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);

	// 异步任务节点：调度连线一并删除，链照样接上；子流程留着（变成没有被触发的子流程）。
	await nodeCard(page, "dispatch").click();
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "dispatch")).toHaveCount(0);
	await expect
		.poll(() => edges(page))
		.toEqual(["chain:entry->fetch", "chain:fetch->ping", "chain:sub_entry->sub_ping"]);
	await expect(nodeCard(page, "sub_entry")).toBeVisible();
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);

	// 入口节点删不掉。
	await nodeCard(page, "entry").click();
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "entry")).toBeVisible();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
});

test("断开入线、断开出线：只删对应的连线，可以撤销", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	let menu = await openMenu(page, "dispatch");
	await menu.getByRole("menuitem", { name: "断开入线" }).click();
	await expect
		.poll(() => edges(page))
		.toEqual(ORIGINAL.filter((e) => e !== "chain:fetch->dispatch"));
	// 断开后 fetch 成了链尾，dispatch 没有入线了。
	menu = await openMenu(page, "dispatch");
	await expect(menu.getByRole("menuitem", { name: /断开入线/ })).toBeDisabled();
	// 出线只算链上的连线：调度连线留着。
	await menu.getByRole("menuitem", { name: "断开出线" }).click();
	await expect
		.poll(() => edges(page))
		.toEqual(["chain:entry->fetch", "chain:sub_entry->sub_ping", "dispatch:dispatch->sub_entry"]);

	// 子流程入口节点的入线是调度连线。
	menu = await openMenu(page, "sub_entry");
	await menu.getByRole("menuitem", { name: "断开入线" }).click();
	await expect.poll(() => edges(page)).toEqual(["chain:entry->fetch", "chain:sub_entry->sub_ping"]);

	const undo = dock(page).getByRole("button", { name: "撤销" });
	await undo.click();
	await undo.click();
	await undo.click();
	await expect.poll(() => edges(page)).toEqual(ORIGINAL);
	await expect(undo).toBeDisabled();
});

test("运行状态模式下节点菜单只有复制节点 ID、复制输出引用", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await switchMode(page, "run");
	await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);

	const menu = await openMenu(page, "fetch");
	await expect(menu.getByRole("menuitem")).toHaveText(["复制节点 ID", "复制输出引用"]);
	await menu.getByRole("menuitem", { name: "复制输出引用" }).click();
	await page
		.getByRole("menu", { name: "复制输出引用" })
		.getByRole("menuitem", { name: "status" })
		.click();
	await expect.poll(() => clipboard(page)).toBe("${{ nodes.fetch.outputs.status }}");

	// 键盘同样只有这两项；Delete 不删除节点。
	await page.keyboard.press("Shift+F10");
	await expect(menu.getByRole("menuitem")).toHaveText(["复制节点 ID", "复制输出引用"]);
	await page.keyboard.press("Escape");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "fetch")).toBeVisible();
});
