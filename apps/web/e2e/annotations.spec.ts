import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import { dropDocumentFields } from "../../server/test/support/legacy-document.js";
import {
	annotated,
	annotateNodes,
	annotationBand,
	annotationColors,
	annotationFrame,
	annotationNoteBox,
	annotationTitleBox,
	frames,
	memberList,
	savedAnnotations,
	type TestAnnotation,
} from "./annotation-support";
import {
	addAfter,
	createEditorScenario,
	dock,
	editorDocument,
	inspector,
	nodeCard,
	nodeMenu,
	openEditor,
	switchMode,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario, publishPackage, triggerRun } from "./support";
import { showCanvases } from "./versions-support";

// 注释框（#310）：多选后从浮动工具条新建（#818），从节点右键菜单加入、移出（只用键盘也行）；画在画布上，范围由成员算出；
// 点标题带选中，在检查器里改标题、备注、成员，删除注释框；移出最后一个成员时注释框留着（#818）；删节点时同步更新；
// 运行状态和版本查看里也显示。

const NOTE = "先建用户再查订单\n订单号由 fetch 生成";

/** editorDocument 去掉必填的入口参数（给了默认值），不填参数也能触发运行。 */
const triggerable = {
	...editorDocument,
	nodes: editorDocument.nodes.map((n) =>
		n.id === "entry"
			? { ...n, params: [{ name: "biz_date", type: "string", default: "2026-01-01" }] }
			: n,
	),
};

const openMenu = async (page: Page, id: string) => {
	await nodeCard(page, id).click({ button: "right" });
	await expect(nodeMenu(page)).toBeVisible();
	return nodeMenu(page);
};
/** 卡片整个落在注释框里：成员变化之后框要到下一次渲染才更新，断言时用 `expect.poll` 等它。 */
const framesCard = (page: Page, annotation: string, card: string) => async () =>
	frames(await box(annotationFrame(page, annotation)), await box(nodeCard(page, card)));
const joinMenu = (page: Page) => page.getByRole("menu", { name: "加入注释框" });
const leaveMenu = (page: Page) => page.getByRole("menu", { name: "移出注释框" });

/** 在打开的节点菜单里按 ↓，直到高亮的项以 `text` 开头。 */
async function arrowTo(page: Page, text: string) {
	const highlighted = nodeMenu(page).locator('[role="menuitem"][data-highlighted]');
	for (let i = 0; i < 12; i++) {
		await page.keyboard.press("ArrowDown");
		await expect(highlighted).toHaveCount(1);
		if ((await highlighted.textContent())?.startsWith(text)) return;
	}
	throw new Error(`节点菜单里没有「${text}」`);
}

async function save(page: Page, version: number) {
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText(`已保存为版本 ${version}`)).toBeVisible();
}

async function scenarioWith(
	cp: Parameters<typeof createEditorScenario>[0],
	annotations: TestAnnotation[],
) {
	await publishPackage(cp);
	return createScenario(cp, "日终数据处理", annotated(annotations));
}

test("多选后从浮动工具条新建注释框，标题输入框拿到焦点；从节点菜单加入、移出其他节点，框跟着成员变；移出最后一个成员时注释框留着；写标题和备注，保存刷新后还在", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	let menu = await openMenu(page, "fetch");
	await expect(menu.getByRole("menuitem", { name: /注释框/ })).toHaveText([
		"加入注释框没有可以加入的注释框",
		"移出注释框这个节点不在注释框里",
	]);
	await page.keyboard.press("Escape");

	await annotateNodes(page, ["fetch", "dispatch"]);
	// 新建后选中这个注释框，标题输入框拿到焦点，默认标题整段选中，直接输入就替换掉。
	await expect(annotationTitleBox(page)).toBeFocused();
	await expect(annotationTitleBox(page)).toHaveValue("注释框 1");
	await expect(annotationBand(page, "注释框 1")).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.type("造测试数据");
	await expect(annotationTitleBox(page)).toHaveValue("造测试数据");
	await expect(inspector(page).getByRole("heading", { name: "造测试数据" })).toBeVisible();
	await expect(annotationBand(page, "造测试数据")).toBeVisible();
	const frame = annotationFrame(page, "annotation_1");
	await expect.poll(framesCard(page, "annotation_1", "fetch")).toBe(true);
	await expect.poll(framesCard(page, "annotation_1", "ping")).toBe(false);
	await expect(memberList(page).getByRole("listitem")).toHaveText([/fetch/, /dispatch/]);

	// 加入：ping 进来，框从 fetch 一直包到 ping。
	menu = await openMenu(page, "ping");
	await menu.getByRole("menuitem", { name: "加入注释框" }).click();
	await expect(joinMenu(page).getByRole("menuitem")).toHaveText(["造测试数据annotation_1"]);
	await joinMenu(page)
		.getByRole("menuitem", { name: /造测试数据/ })
		.click();
	await expect(nodeMenu(page)).toHaveCount(0);
	for (const node of ["fetch", "dispatch", "ping"]) {
		await expect.poll(framesCard(page, "annotation_1", node)).toBe(true);
	}
	// ping 已经在里面了：没有别的注释框可以加入；能从这个注释框移出。
	menu = await openMenu(page, "ping");
	await expect(menu.getByRole("menuitem", { name: /^加入注释框/ })).toBeDisabled();
	await menu.getByRole("menuitem", { name: /^移出注释框/ }).click();
	await expect(leaveMenu(page).getByRole("menuitem")).toHaveText(["造测试数据annotation_1"]);
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");

	// 移出 fetch、dispatch：框只剩 ping。
	for (const node of ["fetch", "dispatch"]) {
		menu = await openMenu(page, node);
		await menu.getByRole("menuitem", { name: /^移出注释框/ }).click();
		await leaveMenu(page)
			.getByRole("menuitem", { name: /造测试数据/ })
			.click();
		await expect.poll(framesCard(page, "annotation_1", node)).toBe(false);
	}
	await expect.poll(framesCard(page, "annotation_1", "ping")).toBe(true);
	// 移出最后一个成员：注释框留着（没有成员，画布上不画，检查结果里多一条「没有成员」的警告），节点不动；
	// 删除只在检查器里（#818）。一步撤销恢复。
	const ping = await box(nodeCard(page, "ping"));
	menu = await openMenu(page, "ping");
	await menu.getByRole("menuitem", { name: /^移出注释框/ }).click();
	await expect(leaveMenu(page).getByRole("menuitem")).toHaveText(["造测试数据annotation_1"]);
	await expect(leaveMenu(page).getByRole("menuitem")).toBeEnabled();
	await leaveMenu(page)
		.getByRole("menuitem", { name: /造测试数据/ })
		.click();
	await expect(frame).toHaveCount(0);
	expect(await box(nodeCard(page, "ping"))).toEqual(ping);
	await expect(page.getByRole("button", { name: "1 条警告" })).toBeVisible();
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(frame).toBeVisible();
	await expect.poll(framesCard(page, "annotation_1", "ping")).toBe(true);

	// 点标题选中注释框，写备注：框里最上方出现注释框的备注卡片，直接显示备注；框上没有备注图标（备注图标只在节点卡片上）。
	await nodeCard(page, "entry").click();
	await annotationBand(page, "造测试数据").click();
	await expect(annotationBand(page, "造测试数据")).toHaveAttribute("aria-pressed", "true");
	await annotationNoteBox(page).fill(`  ${NOTE}  `);
	const noteCard = frame.locator("[data-annotation-note]");
	await expect(noteCard).toHaveText(NOTE);
	await expect(frame.locator('[data-slot="note-icon"]')).toHaveCount(0);
	await expect(annotationBand(page, "造测试数据")).toHaveAccessibleDescription(NOTE);

	await save(page, 2);
	expect(await savedAnnotations(controlPlane, id)).toEqual([
		{ id: "annotation_1", title: "造测试数据", note: NOTE, nodes: ["ping"], subflows: [] },
	]);
	await page.reload();
	await expect(annotationBand(page, "造测试数据")).toBeVisible();
	await expect.poll(framesCard(page, "annotation_1", "ping")).toBe(true);
	await expect(noteCard).toHaveText(NOTE);
	await annotationBand(page, "造测试数据").click();
	await expect(annotationNoteBox(page)).toHaveValue(NOTE);
	await expect(annotationTitleBox(page)).toHaveValue("造测试数据");
});

test("只用键盘：Shift+→ 加选、Tab 到浮动工具条新建注释框、输入标题，Esc 回到画布，方向键换到另一个节点，再用菜单把它加入", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(nodeCard(page, "dispatch")).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(
		page
			.getByRole("toolbar", { name: "选中节点的工具条" })
			.getByRole("button", { name: "新建注释框" }),
	).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(annotationTitleBox(page)).toBeFocused();
	await page.keyboard.type("拉取快照");
	await page.keyboard.press("Escape");
	await expect(page.getByRole("region", { name: /^编排画布/ })).toBeFocused();

	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "ping")).toBeFocused();
	await page.keyboard.press("Shift+F10");
	await expect(nodeMenu(page)).toBeFocused();
	await arrowTo(page, "加入注释框");
	await page.keyboard.press("ArrowRight");
	await expect(joinMenu(page).getByRole("menuitem", { name: /拉取快照/ })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(nodeMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "ping")).toBeFocused();

	await annotationBand(page, "拉取快照").click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/fetch/, /dispatch/, /ping/]);
});

test("选中注释框后按 Enter，焦点移到检查器里的标题输入框；Esc 回到画布", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "主链后半段", nodes: ["dispatch", "ping"] },
	]);
	await openEditor(page, id);
	await annotationBand(page, "主链后半段").click();
	await expect(annotationBand(page, "主链后半段")).toHaveAttribute("aria-pressed", "true");

	// 用键盘：焦点在画布区域上，注释框是选中的。
	const canvas = page.getByRole("region", { name: /^编排画布/ });
	await canvas.focus();
	await page.keyboard.press("Enter");
	await expect(annotationTitleBox(page)).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(canvas).toBeFocused();
});

test("检查器：逐个移出成员、跳到成员，删除注释框时成员节点不动；添加、修改、删除都能撤销和重做", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{
			id: "annotation_1",
			title: "主链后半段",
			nodes: ["dispatch", "ping"],
			subflows: ["sub_entry"],
		},
	]);
	await openEditor(page, id);
	await annotationBand(page, "主链后半段").click();
	await expect(inspector(page).getByRole("heading", { name: "主链后半段" })).toBeVisible();
	await expect(inspector(page)).toContainText("annotation_1");
	await expect(memberList(page).getByRole("listitem")).toHaveText([
		/dispatch/,
		/ping/,
		/子流程 sub_entry/,
	]);

	// 跳到成员：选中并定位到那个节点。
	await memberList(page).getByRole("button", { name: "前往 ping" }).click();
	await expect(nodeCard(page, "ping")).toHaveAttribute("aria-pressed", "true");

	await annotationBand(page, "主链后半段").click();
	await memberList(page).getByRole("button", { name: "移出 dispatch" }).click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/, /子流程 sub_entry/]);
	await memberList(page).getByRole("button", { name: "移出 子流程 sub_entry" }).click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/]);
	// 移出最后一个成员：注释框留着，检查器还是它，成员列表空了、写着画布上不显示；画布上不画框，节点不动（#818）。
	// 一步撤销恢复。
	const lastPing = await box(nodeCard(page, "ping"));
	await expect(memberList(page).getByRole("button", { name: "移出 ping" })).toBeEnabled();
	await memberList(page).getByRole("button", { name: "移出 ping" }).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);
	await expect(inspector(page).getByRole("heading", { name: "主链后半段" })).toBeVisible();
	await expect(memberList(page).getByRole("listitem")).toHaveCount(0);
	await expect(inspector(page)).toContainText("没有成员，画布上不显示这个框。");
	expect(await box(nodeCard(page, "ping"))).toEqual(lastPing);
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(annotationFrame(page, "annotation_1")).toBeVisible();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/]);

	// 撤销、重做成员的修改。
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/, /子流程 sub_entry/]);
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/]);

	// 改标题：连续输入合成一步撤销。
	await annotationTitleBox(page).fill("收尾");
	await expect(annotationBand(page, "收尾")).toBeVisible();
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(annotationBand(page, "主链后半段")).toBeVisible();
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(annotationBand(page, "收尾")).toBeVisible();

	// 删除注释框：成员节点不动，检查器回到场景设置。
	const ping = await box(nodeCard(page, "ping"));
	await inspector(page).getByRole("button", { name: "删除注释框" }).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);
	await expect(inspector(page).getByRole("heading", { name: "场景设置" })).toBeVisible();
	expect(await box(nodeCard(page, "ping"))).toEqual(ping);
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(annotationBand(page, "收尾")).toBeVisible();
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);

	// 添加也能撤销。「前往 ping」把镜头移到链尾，fetch 落到了侧栏底下：先适配视图让整条链回到画布里。
	await dock(page).getByRole("button", { name: "适配视图" }).click();
	await annotateNodes(page, ["fetch", "dispatch"]);
	await expect(annotationFrame(page, "annotation_1")).toBeVisible();
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);
	await expect(page.getByText("有未保存的修改")).toBeVisible();
});

test("检查器里选颜色：框跟着换色，换一次是一步撤销；保存刷新后还在，选回灰色时文档里去掉 color", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "准备数据", note: NOTE, nodes: ["fetch"] },
	]);
	await openEditor(page, id);
	const frame = annotationFrame(page, "annotation_1");
	const panel = () => frame.evaluate((el) => getComputedStyle(el).backgroundColor);
	await expect(frame).toHaveAttribute("data-annotation-color", "gray");
	const gray = await panel();

	await annotationBand(page, "准备数据").click();
	const colors = annotationColors(page);
	await expect(colors.getByRole("button")).toHaveText(["灰", "蓝", "绿", "黄", "橙", "粉"]);
	await expect(colors.getByRole("button", { name: "灰" })).toHaveAttribute("aria-pressed", "true");
	await colors.getByRole("button", { name: "蓝" }).click();
	await expect(frame).toHaveAttribute("data-annotation-color", "blue");
	await expect(colors.getByRole("button", { name: "蓝" })).toHaveAttribute("aria-pressed", "true");
	await expect(colors.getByRole("button", { name: "灰" })).toHaveAttribute("aria-pressed", "false");
	expect(await panel()).not.toBe(gray);
	await colors.getByRole("button", { name: "粉" }).click();
	await expect(frame).toHaveAttribute("data-annotation-color", "pink");
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(frame).toHaveAttribute("data-annotation-color", "blue");

	await save(page, 2);
	expect((await savedAnnotations(controlPlane, id))?.[0]?.color).toBe("blue");
	await page.reload();
	await expect(annotationFrame(page, "annotation_1")).toHaveAttribute(
		"data-annotation-color",
		"blue",
	);

	await annotationBand(page, "准备数据").click();
	await annotationColors(page).getByRole("button", { name: "灰" }).click();
	await expect(annotationFrame(page, "annotation_1")).toHaveAttribute(
		"data-annotation-color",
		"gray",
	);
	await save(page, 3);
	expect((await savedAnnotations(controlPlane, id))?.[0]).not.toHaveProperty("color");
});

test("标题为空时是字段错误，不能保存；保存被拦下时选中这个注释框并聚焦标题", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "造测试数据", nodes: ["fetch"] },
	]);
	await openEditor(page, id);
	await annotationBand(page, "造测试数据").click();
	await annotationTitleBox(page).fill("  ");
	await expect(inspector(page).getByText("不能为空")).toBeVisible();
	await expect(page.getByText("1 处字段错误")).toBeVisible();

	await nodeCard(page, "entry").click();
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(annotationTitleBox(page)).toBeFocused();
	await annotationTitleBox(page).fill("造测试数据 v2");
	await save(page, 2);
	expect((await savedAnnotations(controlPlane, id))?.[0]?.title).toBe("造测试数据 v2");
});

test("删除节点时成员同步更新：删掉的节点和子流程入口从注释框里去掉，成员删光的注释框一起删除；一次撤销全部恢复", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "主链", nodes: ["fetch", "ping"] },
		{ id: "annotation_2", title: "派发", nodes: ["dispatch"] },
		{ id: "annotation_3", title: "子流程", subflows: ["sub_entry"] },
	]);
	await openEditor(page, id);
	const before = await Promise.all(
		["annotation_1", "annotation_2", "annotation_3"].map((a) => box(annotationFrame(page, a))),
	);

	await nodeCard(page, "fetch").click();
	await nodeCard(page, "dispatch").click({ modifiers: ["ControlOrMeta"] });
	await nodeCard(page, "sub_entry").click({ modifiers: ["ControlOrMeta"] });
	await page.keyboard.press("Delete");
	await expect(nodeCard(page, "fetch")).toHaveCount(0);
	await expect(annotationFrame(page, "annotation_2")).toHaveCount(0);
	await expect(annotationFrame(page, "annotation_3")).toHaveCount(0);
	expect(
		frames(await box(annotationFrame(page, "annotation_1")), await box(nodeCard(page, "ping"))),
	).toBe(true);
	await annotationBand(page, "主链").click();
	await expect(memberList(page).getByRole("listitem")).toHaveText([/ping/]);

	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(nodeCard(page, "fetch")).toBeVisible();
	const after = await Promise.all(
		["annotation_1", "annotation_2", "annotation_3"].map((a) => box(annotationFrame(page, a))),
	);
	expect(after).toEqual(before);
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);
});

test("子流程成员：往子流程里加节点，框跟着变大；画在子流程区域下面，后添加的画在上层", async ({
	page,
	controlPlane,
}) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "对账子流程", subflows: ["sub_entry"] },
		{ id: "annotation_2", title: "同一个子流程", subflows: ["sub_entry"] },
	]);
	await openEditor(page, id);
	const region = page.getByRole("region", { name: "子流程 sub_entry" });
	const first = await box(annotationFrame(page, "annotation_1"));
	expect(frames(first, await box(region))).toBe(true);

	// 两个注释框范围相同：后添加的那个标题带被抬到上面一行，点它的带选中它自己。
	expect(await box(annotationFrame(page, "annotation_2"))).toEqual(first);
	const band = await box(annotationBand(page, "同一个子流程"));
	await page.mouse.click(band.x + 8, band.y + band.height / 2);
	await expect(annotationBand(page, "同一个子流程")).toHaveAttribute("aria-pressed", "true");

	await (await addAfter(page, "sub_ping")).getByRole("option", { name: /停止子流程/ }).click();
	await expect(nodeCard(page, "stop_subflow_1")).toBeVisible();
	// 新节点接在 sub_ping 右边，视图随后平移过去：在同一时刻量框、新节点和子流程区域。
	const frame = annotationFrame(page, "annotation_1");
	await expect
		.poll(async () => {
			const grown = await box(frame);
			const added = await box(nodeCard(page, "stop_subflow_1"));
			const sub = await box(region);
			return grown.width > first.width && frames(grown, added) && frames(grown, sub);
		})
		.toBe(true);
});

test("抬起来的标题带不落到节点卡片底下：两个框顶边相同时，后画的标题带越过上面的卡片", async ({
	page,
	controlPlane,
}) => {
	// 两个注释框框住同一个节点，顶边相同：后画的标题带被抬到前一个上面。正上方 110 个单位的节点卡片
	// 就在它落脚的附近——注释框画在节点下面，抬进卡片里既看不见也点不到（#337）。
	await publishPackage(controlPlane);
	const id = await createScenario(
		controlPlane,
		"日终数据处理",
		annotated(
			[
				{ id: "annotation_1", title: "第一段", nodes: ["ping"] },
				{ id: "annotation_2", title: "第二段", nodes: ["ping"] },
			],
			{
				...editorDocument,
				nodes: [
					...editorDocument.nodes,
					{
						id: "above",
						kind: "package",
						package: "demo-checks",
						node: "ping",
						position: { x: 900, y: -110 },
						inputs: { host: "localhost" },
					},
				],
			},
		),
	);
	await openEditor(page, id);
	const band = (annotation: string) =>
		annotationFrame(page, annotation).locator("[data-annotation-band]");
	// 抬了几像素写在 DOM 上（0 不写）：后画的那个抬起来了，贴框顶的那个没有。
	await expect(band("annotation_2")).toHaveAttribute("data-annotation-band-lift", /^[1-9]\d*$/);
	await expect(page.locator("[data-annotation-band-lift]")).toHaveCount(1);

	// 不变式：抬起来（lift > 0）的标题带不压在任何节点卡片上。贴框顶那一条（lift = 0）保留原有豁免——
	// 它本来就在那儿，最多压着上一行卡片的底边一点，和没有这个规则之前一样。
	const covered = () =>
		page.evaluate(() => {
			const overlaps = (a: DOMRect, b: DOMRect) =>
				a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
			const lifted = [...document.querySelectorAll<HTMLElement>("[data-annotation-band]")].filter(
				(element) => Number(element.dataset.annotationBandLift ?? 0) > 0,
			);
			if (lifted.length === 0) return ["没有抬起来的标题带"];
			const cards = [...document.querySelectorAll<HTMLElement>("[data-node-id]")];
			return lifted.flatMap((element) => {
				const rect = element.getBoundingClientRect();
				const id = element.closest("[data-annotation]")?.getAttribute("data-annotation") ?? "?";
				return cards
					.filter((card) => overlaps(rect, card.getBoundingClientRect()))
					.map((card) => `${id} 的标题带压住了节点卡片 ${card.dataset.nodeId}`);
			});
		});
	await expect.poll(covered, { message: "抬起来的标题带落到节点卡片底下" }).toEqual([]);
});

test("缩小画布：标题带的文字跟着语义缩放，屏幕上不小于 12px", async ({ page, controlPlane }) => {
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "造测试数据", nodes: ["fetch", "dispatch"] },
	]);
	await openEditor(page, id);
	const title = annotationBand(page, "造测试数据").getByText("造测试数据");
	for (let i = 0; i < 12; i++) await dock(page).getByRole("button", { name: "缩小" }).click();
	await expect(page.getByRole("status", { name: "缩放比例" })).toHaveText("30%");
	// 屏幕字号 = 字号 × 画布实际的缩放比例（--canvas-zoom）；等缩放动画停在 30% 再量。
	const zoom = () =>
		title.evaluate((el) =>
			Number(
				getComputedStyle(el.closest("[data-lod]") as Element).getPropertyValue("--canvas-zoom"),
			),
		);
	await expect.poll(zoom).toBeCloseTo(0.3, 5);
	const fontPx = await title.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
	expect(fontPx * (await zoom())).toBeGreaterThanOrEqual(12 - 0.01);
	await expect(title).toBeVisible();
});

test("打开画布时适配视图把注释框的范围也算进去：外沿不被检查器、视口和工具条挡住", async ({
	page,
	controlPlane,
}) => {
	// 子流程成员的框在子流程区域外面再留一圈，右边比最右的节点宽出 48 个单位：按节点算的话，
	// 节点刚好贴着适配的边距，框的右沿就伸到检查器下面去了。
	const id = await scenarioWith(controlPlane, [
		{ id: "annotation_1", title: "对账子流程", subflows: ["sub_entry"] },
	]);
	await openEditor(page, id);

	const [frame, panel, tools] = [
		await box(annotationFrame(page, "annotation_1")),
		await box(inspector(page)),
		await box(dock(page)),
	];
	expect(frame.x, "框的左沿").toBeGreaterThanOrEqual(0);
	expect(frame.y, "框的上沿").toBeGreaterThanOrEqual(0);
	expect(frame.x + frame.width, "框的右沿").toBeLessThanOrEqual(panel.x);
	expect(frame.y + frame.height, "框的下沿").toBeLessThanOrEqual(tools.y);
});

test("运行状态模式和版本查看画布显示注释框（只读，标题带不能点）；版本对比列出注释框的新增、删除和修改", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({
		name: "agent-linux",
		slots: 2,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	const v1 = annotated(
		[
			{ id: "annotation_1", title: "造测试数据", nodes: ["fetch"] },
			{ id: "annotation_2", title: "旧的一段", nodes: ["ping"] },
		],
		triggerable,
	);
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "日终数据处理", v1);
	const v2 = annotated(
		[
			{
				id: "annotation_1",
				title: "准备数据",
				note: "两步都要成功",
				color: "green",
				nodes: ["fetch", "dispatch"],
			},
			{ id: "annotation_3", title: "对账", subflows: ["sub_entry"] },
		],
		triggerable,
	);
	const res = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({ base_version: 1, document: v2 }),
	});
	expect(res.status, await res.text()).toBe(201);
	await triggerRun(controlPlane, id);

	// 运行状态：显示运行绑定的版本（第 2 版）的注释框，只读。
	await openEditor(page, id);
	await switchMode(page, "run");
	await expect(annotationFrame(page, "annotation_3")).toBeVisible();
	await expect(annotationFrame(page, "annotation_1")).toContainText("准备数据");
	await expect(annotationFrame(page, "annotation_1")).toHaveAttribute(
		"data-annotation-color",
		"green",
	);
	await expect(page.getByRole("button", { name: /^选中注释框/ })).toHaveCount(0);
	await switchMode(page, "edit");
	await expect(annotationBand(page, "准备数据")).toBeVisible();

	// 版本对比：字段级并排 diff 列出注释框的新增、删除和修改，两侧的只读画布都画出注释框。
	await page.goto(`/orchestrations/${id}/versions?a=1&b=2`);
	const diff = page.getByRole("region", { name: "差异" });
	const rows = diff.getByRole("list", { name: "字段差异" }).getByRole("listitem");
	const row = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });
	await expect(row("新增注释框").locator("del")).toHaveText("—");
	await expect(row("新增注释框").locator("ins")).toHaveText("对账（annotation_3）");
	await expect(row("删除注释框").locator("del")).toHaveText("旧的一段（annotation_2）");
	await expect(row("删除注释框").locator("ins")).toHaveText("—");
	const title = row("准备数据 · 标题");
	await expect(title.locator("del")).toHaveText("造测试数据");
	await expect(title.locator("ins")).toHaveText("准备数据");
	const note = row("准备数据 · 备注");
	await expect(note.locator("del")).toHaveText("—");
	await expect(note.locator("ins")).toHaveText("两步都要成功");
	const members = row("准备数据 · 成员节点");
	await expect(members.locator("del")).toHaveText("fetch");
	await expect(members.locator("ins")).toHaveText("fetch、dispatch");
	const color = row("准备数据 · 颜色");
	await expect(color.locator("del")).toHaveText("灰");
	await expect(color.locator("ins")).toHaveText("绿");
	await showCanvases(page);
	const a = page.getByRole("region", { name: "版本 1（只读）" });
	const b = page.getByRole("region", { name: "版本 2（只读）" });
	await expect(a.locator('[data-annotation="annotation_2"]')).toBeVisible();
	await expect(b.locator('[data-annotation="annotation_3"]')).toBeVisible();
	await expect(b.locator('[data-annotation="annotation_1"]')).toHaveAttribute(
		"data-annotation-color",
		"green",
	);
	await expect(b.locator('[data-annotation="annotation_1"] [data-annotation-note]')).toHaveText(
		"两步都要成功",
	);
	await expect(page.getByRole("button", { name: /^选中注释框/ })).toHaveCount(0);
});

test("运行绑定的是升级前保存的版本（库里的文档没有 annotations）：选中注释框后切到运行状态，页面照常显示", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({
		name: "agent-linux",
		slots: 2,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "日终数据处理", triggerable);
	await triggerRun(controlPlane, id);
	const res = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({
			base_version: 1,
			document: annotated(
				[{ id: "annotation_1", title: "造测试数据", nodes: ["fetch"] }],
				triggerable,
			),
		}),
	});
	expect(res.status, await res.text()).toBe(201);
	await dropDocumentFields(controlPlane, id, ["annotations"], 1);

	await openEditor(page, id);
	await annotationBand(page, "造测试数据").click();
	await switchMode(page, "run");
	// 运行绑定的第 1 版（没有注释框）加载出来、节点叠加上运行状态之后，页面还在。
	await expect(annotationFrame(page, "annotation_1")).toHaveCount(0);
	await expect(nodeCard(page, "fetch")).toHaveAttribute("data-run");
	await expect(page.getByText("Something went wrong")).toHaveCount(0);

	await switchMode(page, "edit");
	await expect(annotationBand(page, "造测试数据")).toHaveAttribute("aria-pressed", "true");
});
