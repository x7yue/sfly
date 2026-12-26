import type { Locator, Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import {
	createEditorScenario,
	dock,
	editorDocument,
	headOf,
	inspector,
	nodeCard,
	openEditor,
	revealNodes,
	zoomPastLod,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario, overlap, publishPackage } from "./support";
import { showCanvases } from "./versions-support";

// 节点的备注（#308）：搭场景的人在检查器里写多行备注，卡片第二行出现备注图标，悬停或聚焦时显示全文；
// 备注属于场景版本，版本对比带着它。

const NOTE = "每天 8 点拉取快照\n超时设为 600 秒：镜像很大，冷启动要 5 分钟";
/**
 * 72 行、共 1 800 多个字符：一屏放不下，但没有超过 2000 个字符的上限。
 * 原来 60 行就够：那时提示文字 13/20，900 高的视口里 60 行约 1 092px 高，滚到底能滚 200px。#1396 把提示改成 12/16 之后
 * 60 行只有 972px 高，提示区最高露 888px，总共只能滚 84px，PageDown 一下就到头；加到 72 行（约 1160px）留出两三百像素，
 * 翻页键才有东西可翻。
 */
const LONG_NOTE = Array.from(
	{ length: 72 },
	(_, i) => `第 ${i + 1} 行：${"这一行的内容".repeat(3)}`,
).join("\n");

const noteIcon = (page: Page, id: string) => nodeCard(page, id).locator('[data-slot="note-icon"]');
const noteBox = (page: Page) => inspector(page).getByRole("textbox", { name: "备注" });
const tooltip = (page: Page) => page.getByRole("tooltip");

async function waitForTooltipSettled(page: Page, tip: Locator, minX = 0) {
	const viewport = page.viewportSize();
	await expect
		.poll(async () => {
			const b = await tip.boundingBox();
			if (!b) return false;
			const inViewport =
				b.x >= 0 &&
				b.y >= 0 &&
				b.x + b.width <= (viewport?.width ?? 0) &&
				b.y + b.height <= (viewport?.height ?? 0);
			// Base UI 的长提示可以贴着视口上边缘，关键是禁止未定位的 (0, 0) 首帧。
			return inViewport && (b.x > minX || b.y > 0);
		})
		.toBe(true);
}

/**
 * 缩放按钮的视口动画由 JS 逐帧驱动（150 毫秒）。放大之后马上悬停的话，悬停可能落在动画中途：鼠标移到图标上之后画布接着放大，
 * 图标从鼠标底下移开，提示就不出现（#623、#832：CI 的截图里悬停那一刻缩放是 82%，之后到了 93%，现场是「图标没被悬停到」）。
 * 要悬停的用例测的是备注的提示，不是缩放动画：开「减少动效」，缩放直接跳到终点（`viewportDuration`）。
 */
const jumpZoom = (page: Page) => page.emulateMedia({ reducedMotion: "reduce" });

/**
 * 悬停图标，等提示显示全文。提示没有出现时，错误信息里带上悬停那一刻的现场：图标有没有被悬停到、有没有被别的元素盖住、
 * 画布是不是还在动、提示是不是出现了又关了。
 */
async function hoverShowsNote(page: Page, icon: Locator, text: string) {
	await icon.hover();
	try {
		await expect(tooltip(page)).toHaveText(text);
	} catch (error) {
		const scene = await icon
			.evaluate(async (el) => {
				const rect = () => el.getBoundingClientRect();
				const before = rect();
				await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
				const after = rect();
				const at = document.elementFromPoint(
					before.x + before.width / 2,
					before.y + before.height / 2,
				);
				return {
					hovered: el.matches(":hover"),
					popupOpen: el.hasAttribute("data-popup-open"),
					hitIsIcon: at !== null && el.contains(at),
					hit: at ? `${at.tagName}[${at.getAttribute("data-slot") ?? ""}]` : null,
					movedWithin2Frames: [after.x - before.x, after.y - before.y],
					box: [before.x, before.y, before.width, before.height].map(Math.round),
					lod: document.querySelector("[data-lod]")?.getAttribute("data-lod") ?? null,
					tooltips: document.querySelectorAll('[role="tooltip"]').length,
				};
			})
			.catch((reason: unknown) => `（取现场失败：${String(reason)}）`);
		throw new Error(`${(error as Error).message}\n悬停时的现场：${JSON.stringify(scene)}`);
	}
}

async function save(page: Page, version: number) {
	await page.getByRole("button", { name: /保存/ }).click();
	await expect(page.getByText(`已保存为版本 ${version}`)).toBeVisible();
}

type Noted = { id: string; note?: string };
const savedNote = async (cp: TestControlPlane, scenario: string, node: string) =>
	((await headOf(cp, scenario)).document.nodes as Noted[]).find((n) => n.id === node)?.note;

async function writeNote(page: Page, node: string, note: string) {
	await nodeCard(page, node).click();
	await noteBox(page).fill(note);
}

test("写备注：卡片第二行出现备注图标，没有备注的节点没有，卡片尺寸不变；保存刷新后图标还在", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await zoomPastLod(page);
	await expect(page.locator('[data-slot="note-icon"]')).toHaveCount(0);

	await revealNodes(page, [nodeCard(page, "fetch")]);
	const before = await box(nodeCard(page, "fetch"));
	await nodeCard(page, "fetch").click();
	await expect(noteBox(page)).toHaveValue("");
	await noteBox(page).fill(`  ${NOTE}  `);

	await expect(noteIcon(page, "fetch")).toHaveCount(1);
	await expect(page.locator('[data-slot="note-icon"]')).toHaveCount(1);
	// 图标在卡片第二行的右端，卡片的大小和位置都没变；fetch 没有显示名称（类型标题就是卡片标题），第二行写备注的第一句（第一行）。
	const secondLine = nodeCard(page, "fetch")
		.locator('[data-slot="base-node-title"]')
		.locator("xpath=../following-sibling::div");
	await expect(secondLine.locator("[data-node-subtitle]")).toHaveText("每天 8 点拉取快照");
	await expect(secondLine.locator("[data-slot='note-icon']")).toBeVisible();
	expect(await box(nodeCard(page, "fetch"))).toEqual(before);

	// 只有空白等于没写。
	await noteBox(page).fill(" \n  ");
	await expect(noteIcon(page, "fetch")).toHaveCount(0);
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);
	await noteBox(page).fill(`  ${NOTE}  `);
	await expect(page.getByText("有未保存的修改")).toBeVisible();

	await save(page, 2);
	expect(await savedNote(controlPlane, id, "fetch")).toBe(NOTE);
	expect(await savedNote(controlPlane, id, "ping")).toBeUndefined();

	await page.reload();
	await expect(nodeCard(page, "sub_ping")).toBeVisible();
	await expect(noteIcon(page, "fetch")).toHaveCount(1);
	await expect(page.locator('[data-slot="note-icon"]')).toHaveCount(1);
	await nodeCard(page, "fetch").click();
	await expect(noteBox(page)).toHaveValue(NOTE);
});

test("每种节点都能写备注：入口、异步任务、子流程入口也有图标", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	for (const node of ["entry", "dispatch", "sub_entry"]) {
		await writeNote(page, node, `${node} 的备注`);
		await expect(noteIcon(page, node)).toHaveCount(1);
	}
	await expect(page.locator('[data-slot="note-icon"]')).toHaveCount(3);
});

test("悬停图标显示备注全文，换行照样是两行，移开后消失；卡片的描述里也有备注", async ({
	page,
	controlPlane,
}) => {
	await jumpZoom(page);
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await zoomPastLod(page);
	await writeNote(page, "fetch", NOTE);

	await noteIcon(page, "fetch").hover();
	await expect(tooltip(page)).toBeVisible();
	await expect(tooltip(page)).toHaveText(NOTE);
	const lines = await tooltip(page).evaluate((el) => (el as HTMLElement).innerText.split("\n"));
	expect(lines).toEqual(NOTE.split("\n"));
	// 卡片上的图标只负责悬停；读屏用户在卡片的描述里读到备注。
	await expect(nodeCard(page, "fetch")).toHaveAccessibleDescription(NOTE);

	await page.mouse.move(5, 300);
	await expect(tooltip(page)).toHaveCount(0);
});

test("键盘：用方向键把焦点移到节点上时显示备注，移开后消失；鼠标点选节点时不弹出", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await writeNote(page, "fetch", NOTE);
	await page.mouse.move(5, 300);

	await nodeCard(page, "entry").click();
	await expect(nodeCard(page, "entry")).toBeFocused();
	await expect(tooltip(page)).toHaveCount(0);

	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(tooltip(page)).toHaveText(NOTE);

	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "dispatch")).toBeFocused();
	await expect(tooltip(page)).toHaveCount(0);

	// 点选带备注的节点：焦点在它上面，但不是键盘焦点，不弹出。
	await page.mouse.move(5, 300);
	await nodeCard(page, "fetch").click({ position: { x: 20, y: 30 } });
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(tooltip(page)).toHaveCount(0);
});

test("长备注：提示放得进视口，超出的部分滚动着看全，不被截断", async ({ page, controlPlane }) => {
	await jumpZoom(page);
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await zoomPastLod(page);
	await writeNote(page, "fetch", LONG_NOTE);
	await expect(page.getByText("最多 2000 个字符")).toHaveCount(0);

	await noteIcon(page, "fetch").hover();
	const tip = tooltip(page);
	await expect(tip).toHaveText(LONG_NOTE);
	// 浮层定位是异步算的：先等它落进视口并离开原点首帧，再量最终的框。
	await waitForTooltipSettled(page, tip, 5);
	const shown = await box(tip);

	// 鼠标移进提示里滚动：提示一直开着，滚到底能看到最后一行。
	const text = tip.locator('[data-slot="note-text"]');
	expect(await text.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
	await page.mouse.move(shown.x + shown.width / 2, shown.y + shown.height / 2, { steps: 8 });
	await page.mouse.wheel(0, 20_000);
	await expect
		.poll(() => text.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
		.toBeLessThanOrEqual(1);
	await expect(tip).toBeVisible();
});

test("长备注：焦点在节点上时用 PageDown、PageUp、Home、End 滚动提示，节点不会跳走", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await writeNote(page, "fetch", LONG_NOTE);
	await nodeCard(page, "entry").click();
	await page.mouse.move(5, 300);
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "fetch")).toBeFocused();
	const text = tooltip(page).locator('[data-slot="note-text"]');
	await expect(text).toBeVisible();
	const scrolled = () => text.evaluate((el) => Math.round(el.scrollTop));
	const rest = () => text.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
	expect(await scrolled()).toBe(0);
	// 1920×1080 下提示最高 1078px，72 行的 LONG_NOTE 只比一屏多 ~90–120px（比 900 高视口的 888px 提示区高很多）：
	// 整段可滚距离不足一页，PageDown 一下就滚到底或接近底。所以不比写死的一页像素（原来的 >100），按相对变化断言：
	// PageDown 往下滚、End 到底、PageUp 往回滚、Home 回顶。
	const maxScroll = await text.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight));
	expect(maxScroll, "LONG_NOTE 在默认视口下要高过提示区，才有可滚的余地").toBeGreaterThan(0);

	await page.keyboard.press("PageDown");
	await expect.poll(rest).toBeLessThan(maxScroll - 20);
	const afterPageDown = await scrolled();
	expect(afterPageDown).toBeGreaterThan(20);
	await page.keyboard.press("End");
	await expect.poll(rest).toBeLessThanOrEqual(1);
	await page.keyboard.press("PageUp");
	await expect.poll(scrolled).toBeLessThan(afterPageDown);
	await page.keyboard.press("Home");
	await expect.poll(scrolled).toBe(0);
	await expect(nodeCard(page, "fetch")).toBeFocused();
	await expect(tooltip(page)).toBeVisible();
});

test("同时有警告和备注的节点：键盘聚焦到它时两个提示都显示，不叠在一起", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	const id = await createScenario(controlPlane, "警告加备注", {
		...editorDocument,
		nodes: editorDocument.nodes.map((n) =>
			n.id === "ping" ? { ...n, inputs: { host: "${{ nodes.nope.outputs.x }}" }, note: NOTE } : n,
		),
	});
	await openEditor(page, id);
	await nodeCard(page, "dispatch").click();
	await page.mouse.move(5, 300);

	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "ping")).toBeFocused();
	await expect(tooltip(page)).toHaveCount(2);
	await expect(tooltip(page).filter({ hasText: "引用了不存在的节点 nope" })).toBeVisible();
	await expect(tooltip(page).filter({ hasText: "超时设为 600 秒" })).toBeVisible();
	const [warnings, note] = [
		await box(tooltip(page).filter({ hasText: "引用了不存在的节点 nope" })),
		await box(tooltip(page).filter({ hasText: "超时设为 600 秒" })),
	];
	expect(overlap(warnings, note)).toBe(false);
});

test("缩放：缩小到只留关键信息时图标隐藏（每个写了备注的节点都有，只会添满画面），放大回来后悬停显示的全文不随画布缩小", async ({
	page,
	controlPlane,
}) => {
	await jumpZoom(page);
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await writeNote(page, "fetch", NOTE);
	const lod = page.locator("[data-lod]");

	for (let i = 0; i < 12; i++) await dock(page).getByRole("button", { name: "缩小" }).click();
	await expect(page.getByRole("status", { name: "缩放比例" })).toHaveText("30%");
	await expect(lod).toHaveAttribute("data-lod", "true");
	await expect(noteIcon(page, "fetch")).toBeHidden();

	// 放大到刚好不再只留关键信息：画布仍是缩小的，图标回来了。
	while ((await lod.getAttribute("data-lod")) === "true") {
		await dock(page).getByRole("button", { name: "放大" }).click();
	}
	await expect(noteIcon(page, "fetch")).toBeVisible();
	await hoverShowsNote(page, noteIcon(page, "fetch"), NOTE);
	expect(await tooltip(page).evaluate((el) => getComputedStyle(el).fontSize)).toBe("12px");
});

test("撤销、重做：写备注、清空备注各是一步", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await writeNote(page, "fetch", NOTE);
	await expect(noteIcon(page, "fetch")).toHaveCount(1);

	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(noteBox(page)).toHaveValue("");
	await expect(noteIcon(page, "fetch")).toHaveCount(0);
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);

	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(noteBox(page)).toHaveValue(NOTE);
	await expect(noteIcon(page, "fetch")).toHaveCount(1);

	await save(page, 2);
	await noteBox(page).fill("");
	await expect(noteIcon(page, "fetch")).toHaveCount(0);
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(noteBox(page)).toHaveValue(NOTE);
	await expect(noteIcon(page, "fetch")).toHaveCount(1);
});

test("备注超过 2000 个字符：检查器指出出错的字段，不能保存；改短之后恢复", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await writeNote(page, "fetch", "😀".repeat(2000));
	await expect(inspector(page).getByText("最多 2000 个字符")).toHaveCount(0);

	await noteBox(page).fill("😀".repeat(2001));
	await expect(noteBox(page)).toHaveAttribute("aria-invalid", "true");
	await expect(inspector(page).getByText("最多 2000 个字符")).toBeVisible();
	await expect(page.getByText("1 处字段错误")).toBeVisible();

	await noteBox(page).fill("😀".repeat(2000));
	await expect(inspector(page).getByText("最多 2000 个字符")).toHaveCount(0);
	await save(page, 2);
	expect(await savedNote(controlPlane, id, "fetch")).toBe("😀".repeat(2000));
});

const noted = (note: string) => ({
	...editorDocument,
	nodes: editorDocument.nodes.map((n) => (n.id === "fetch" ? { ...n, note } : n)),
});

async function saveVersion(cp: TestControlPlane, scenario: string, base: number, document: object) {
	const res = await cp.fetch(`/orchestrations/${scenario}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({ base_version: base, document }),
	});
	expect(res.status, await res.text()).toBe(201);
}

test("版本对比：列出备注的新增和修改，字段标签是「备注」，多行照样是多行；版本画布上的图标悬停显示全文", async ({
	page,
	controlPlane,
}) => {
	await jumpZoom(page);
	const id = await createEditorScenario(controlPlane);
	await saveVersion(controlPlane, id, 1, noted(NOTE));
	const edited = "超时改成 300 秒\n不再等镜像预热";
	await saveVersion(controlPlane, id, 2, noted(edited));
	const diff = page.getByRole("region", { name: "差异" });
	const noteRow = diff
		.getByRole("list", { name: "字段差异" })
		.getByRole("listitem")
		.filter({ has: page.getByText(/ · 备注$/) });

	// 版本 1 → 2：节点 fetch 新增了备注（旧值框是「—」）。
	await page.goto(`/orchestrations/${id}/versions?a=1&b=2`);
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v1 已发布 → v2 已发布");
	await expect(noteRow).toHaveCount(1);
	await expect(noteRow.locator("del")).toHaveText("—");
	await expect(diff.locator("ins")).toHaveText(NOTE);
	const lines = await diff.locator("ins").evaluate((el) => (el as HTMLElement).innerText);
	expect(lines.split("\n")).toEqual(NOTE.split("\n"));
	await expect(diff.getByText("note", { exact: true })).toHaveCount(0);

	// 版本 2 → 3：备注改了，旧值和新值都列出来。
	await page.goto(`/orchestrations/${id}/versions?a=2&b=3`);
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v2 已发布 → v3 草稿");
	await expect(diff.locator("del")).toHaveText(NOTE);
	await expect(diff.locator("ins")).toHaveText(edited);

	// 只读的版本画布上，卡片同样有备注图标，悬停看全文。只留关键信息（data-lod=true）时不显示备注图标，放大到
	// 不再只留关键信息后图标出现。1920 宽下对照画布是上下分屏、每块占满整行，打开时适配缩放已经够大（data-lod=false），
	// 所以先把这块画布点「缩小」到只留关键信息，确认图标隐藏，再「放大」回来确认图标出现。
	await showCanvases(page);
	const pane = page.getByRole("region", { name: "版本 3（只读）" });
	await expect(pane.locator('[data-node-id="ping"]')).toBeVisible();
	const icon = pane.locator('[data-node-id="fetch"] [data-slot="note-icon"]');
	// 画布区域自己带着 data-lod。
	while ((await pane.getAttribute("data-lod")) !== "true") {
		await pane.getByRole("button", { name: "缩小" }).click();
	}
	await expect(pane).toHaveAttribute("data-lod", "true");
	await expect(icon).toBeHidden();
	while ((await pane.getAttribute("data-lod")) === "true") {
		await pane.getByRole("button", { name: "放大" }).click();
	}
	await expect(pane.locator('[data-slot="note-icon"]')).toHaveCount(1);
	await hoverShowsNote(page, icon, edited);
});
