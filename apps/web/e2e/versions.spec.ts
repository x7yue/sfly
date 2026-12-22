import type { Page } from "@playwright/test";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { createEditorScenario, headOf, inspector, nodeCard, zoomPastLod } from "./editor-support";
import { expect, test } from "./fixtures";
import { box } from "./support";
import { saveSecondVersion, showCanvases, twoVersions } from "./versions-support";

// 版本历史与对比、恢复、保存冲突（409）。

const versionList = (page: Page) => page.getByRole("list", { name: "版本" });
const versionRow = (page: Page, n: number) =>
	versionList(page)
		.getByRole("listitem")
		.filter({ has: page.getByText(`v${n}`, { exact: true }) });
const pane = (page: Page, n: number) => page.getByRole("region", { name: `版本 ${n}（只读）` });

test("版本历史：版本号、作者、时间；默认对比最新两个版本，展开画布后并排只读、显示子流程区域，差异节点有标记", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);

	await expect(versionList(page).getByRole("listitem")).toHaveCount(2);
	await expect(versionRow(page, 2)).toContainText("bob");
	await expect(versionRow(page, 2)).toContainText("01-01 08:05");
	await expect(versionRow(page, 2)).toContainText("最新");
	await expect(versionRow(page, 1)).toContainText("tester");
	await expect(versionRow(page, 1)).toContainText("01-01 08:00");

	// 选中态是中性高亮（selected-row：--selection 实底 #27272A）；按下的 A / B 小按钮用 border-strong 底（#3F3F46），在选中行上看得出按下。
	const pickedB = versionRow(page, 2).getByRole("button", { name: "把版本 2 放在右侧（B）" });
	await expect(pickedB).toHaveAttribute("aria-pressed", "true");
	await expect(versionRow(page, 2)).toHaveCSS("background-color", "rgb(39, 39, 42)");
	await expect(pickedB).toHaveCSS("background-color", "rgb(63, 63, 70)");
	await expect(versionRow(page, 2)).not.toHaveCSS("background-color", "rgb(250, 250, 250)");

	await showCanvases(page);
	const a = pane(page, 1);
	const b = pane(page, 2);
	await expect(a).toBeVisible();
	await expect(b).toBeVisible();
	expect((await box(a)).x).toBeLessThan((await box(b)).x);
	await expect(a.getByRole("region", { name: "子流程 sub_entry" })).toBeVisible();
	await expect(b.getByRole("region", { name: "子流程 sub_entry" })).toBeVisible();

	// A 侧标出删除和修改的节点，B 侧标出新增和修改的节点。
	await expect(a.locator('[data-node-id="sub_ping"]')).toHaveAttribute("data-mark", "removed");
	await expect(a.locator('[data-node-id="fetch"]')).toHaveAttribute("data-mark", "changed");
	await expect(a.locator('[data-node-id="fetch"]')).toContainText("修改");
	await expect(a.locator('[data-node-id="sub_ping"]')).toContainText("删除");
	await expect(a.locator('[data-node-id="report"]')).toHaveCount(0);
	await expect(b.locator('[data-node-id="report"]')).toHaveAttribute("data-mark", "added");
	await expect(b.locator('[data-node-id="report"]')).toContainText("新增");
	await expect(b.locator('[data-node-id="fetch"]')).toHaveAttribute("data-mark", "changed");
	await expect(b.locator('[data-node-id="ping"]')).not.toHaveAttribute("data-mark", /.+/);

	// 只读：节点拖不动（拖动只平移视图，节点之间的相对位置不变）。
	const fetch = b.locator('[data-node-id="fetch"]');
	const ping = b.locator('[data-node-id="ping"]');
	const offset = async () => {
		const [f, p] = [await box(fetch), await box(ping)];
		return [Math.round(p.x - f.x), Math.round(p.y - f.y)];
	};
	const before = await offset();
	const start = await box(fetch);
	await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
	await page.mouse.down();
	await page.mouse.move(start.x + 100, start.y + 80, { steps: 5 });
	await page.mouse.up();
	expect(await offset()).toEqual(before);

	const diff = page.getByRole("region", { name: "差异" });
	await expect(diff).toContainText("− 版本 1 → + 版本 2");
	await expect(diff).toContainText("+ report");
	await expect(diff).toContainText("− sub_ping");
	await expect(diff).toContainText("https://example.test/v2");

	// 任选两个版本：把版本 1 也放到右侧后两边是同一个版本，只显示一个画布。
	await versionRow(page, 1).getByRole("button", { name: "把版本 1 放在右侧（B）" }).click();
	await expect(page).toHaveURL(/a=1&b=1/);
	await expect(pane(page, 2)).toHaveCount(0);
	await expect(pane(page, 1)).toBeVisible();
	await expect(page.getByRole("region", { name: "差异" })).toContainText("选择两个版本");
	await versionRow(page, 2).getByRole("button", { name: "把版本 2 放在左侧（A）" }).click();
	await expect(page.getByRole("region", { name: "差异" })).toContainText("− 版本 2 → + 版本 1");
	await expect(pane(page, 1).locator('[data-node-id="sub_ping"]')).toHaveAttribute(
		"data-mark",
		"added",
	);
});

test("打开版本页：首屏是版本列表和完整的差异，画布收起；键盘能展开、收起画布（#813）", async ({
	page,
	controlPlane,
	clock,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);

	const diff = page.getByRole("region", { name: "差异" });
	await expect(diff).toContainText("https://example.test/v2");
	// 差异按内容高，不在自己里面滚，整块都在首屏里。
	expect(await diff.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
	const shown = await box(diff);
	expect(shown.y + shown.height).toBeLessThanOrEqual(800);
	await expect(page.locator(".react-flow")).toHaveCount(0);
	await expect(pane(page, 1)).toHaveCount(0);

	const toggle = page.getByRole("button", { name: "对照画布" });
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await toggle.focus();
	await page.keyboard.press("Enter");
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(pane(page, 1)).toBeVisible();
	await expect(pane(page, 2)).toBeVisible();
	// 画布在视野里：展开后滚到按钮和画布那一块。
	await expect(pane(page, 2)).toBeInViewport({ ratio: 0.9 });

	await toggle.focus();
	await page.keyboard.press("Space");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(pane(page, 1)).toHaveCount(0);
});

test("展开对照画布后，改动的节点在缩小视图里也有醒目的标记：上边线外的「新增」「修改」「删除」，描边屏幕上约 2px（#813）", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	await showCanvases(page);
	const a = pane(page, 1);
	const b = pane(page, 2);
	await expect(b.locator('[data-node-id="report"]')).toHaveAttribute("data-mark", "added");
	// 版本画布打开时是缩小视图：卡片右上角的小字隐藏，差异标记仍在，屏幕上 12px。
	await expect(b).toHaveAttribute("data-lod", "true");
	for (const [side, node, label] of [
		[b, "report", "新增"],
		[b, "fetch", "修改"],
		[a, "sub_ping", "删除"],
	] as const) {
		const mark = side.locator(`[data-node-id="${node}"] [data-diff-mark]`);
		await expect(mark).toBeVisible();
		await expect(mark).toHaveText(label);
		expect(Math.round((await box(mark)).height)).toBeGreaterThanOrEqual(15);
		const card = side.locator(`[data-node-id="${node}"]`);
		// 描边在屏幕上的宽度 = CSS 宽度 × 缩放比例（--canvas-zoom 由画布容器继承下来）。
		const border = await card.evaluate((el) => {
			const style = getComputedStyle(el);
			return (
				Number.parseFloat(style.borderTopWidth) * Number(style.getPropertyValue("--canvas-zoom"))
			);
		});
		// 浏览器把描边宽度向下取整到整像素（CSS 像素），缩小视图下屏幕上会比 2px 略细一点。
		expect(border).toBeGreaterThanOrEqual(1.5);
	}
	await expect(b.locator('[data-node-id="ping"] [data-diff-mark]')).toHaveCount(0);
});

test("恢复旧版本：确认后用它的内容生成一个新版本，历史版本不变", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	await expect(versionRow(page, 2).getByRole("button", { name: "恢复" })).toHaveCount(0);

	await versionRow(page, 1).getByRole("button", { name: "恢复" }).click();
	const dialog = page.getByRole("dialog", { name: "恢复版本 1" });
	await expect(dialog).toContainText("生成新的版本 3");
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(versionList(page).getByRole("listitem")).toHaveCount(2);

	await versionRow(page, 1).getByRole("button", { name: "恢复" }).click();
	await dialog.getByRole("button", { name: "恢复为版本 3" }).click();
	await expect(page.getByText("已用版本 1 的内容生成版本 3")).toBeVisible();
	await expect(versionList(page).getByRole("listitem")).toHaveCount(3);
	await expect(versionRow(page, 3)).toContainText("tester");
	await expect(versionRow(page, 3)).toContainText("最新");
	// 恢复后对比恢复出的版本与原版本：内容相同。
	await expect(page).toHaveURL(/a=1&b=3/);
	await expect(page.getByRole("region", { name: "差异" })).toContainText("两边内容相同");

	const v2 = (await (await controlPlane.fetch(`/orchestrations/${id}/versions/2`)).json()) as {
		author: string;
		document: { nodes: { id: string }[] };
	};
	expect(v2.author).toBe("bob");
	expect(v2.document.nodes.map((n) => n.id)).toContain("report");
	const head = await headOf(controlPlane, id);
	expect(head.number).toBe(3);
	expect(head.document.nodes.map((n) => n.id)).toContain("sub_ping");
});

/** 打开画布、给 sub_ping 打开 always（本地修改），然后 bob 在第 1 版之后保存了第 2 版，再保存。 */
async function conflictOnSave(
	page: Page,
	cp: TestControlPlane,
	clock: { advance(ms: number): void },
) {
	const id = await createEditorScenario(cp);
	await page.goto(`/orchestrations/${id}`);
	await zoomPastLod(page);
	await nodeCard(page, "sub_ping").click();
	await inspector(page).getByRole("tab", { name: "执行" }).click();
	await inspector(page).getByRole("switch", { name: "always" }).click();
	await expect(page.getByText("有未保存的修改")).toBeVisible();

	clock.advance(5 * 60_000);
	await saveSecondVersion(cp, id, "bob");
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	await expect(dialog).toBeVisible();
	return { id, dialog };
}

test("保存冲突：弹窗显示对方作者和时间、与最新版本的差异，锁定焦点；放弃本地修改后载入最新版本", async ({
	page,
	controlPlane,
	clock,
}) => {
	const { id, dialog } = await conflictOnSave(page, controlPlane, clock);
	await expect(dialog).toContainText("你基于版本 1 编辑");
	await expect(dialog).toContainText("bob 于 01-01 08:05 保存了版本 2");
	await expect(dialog).toContainText("− 你的本地修改 → + 最新版本 2");
	await expect(dialog).toContainText("− sub_ping");
	await expect(dialog).toContainText("+ report");

	// 焦点锁定在弹窗里。
	for (let i = 0; i < 8; i++) {
		await page.keyboard.press("Tab");
		// 从最后一个元素 Tab 时，焦点先落到弹窗外的焦点守卫上、再被拉回弹窗，所以要轮询而不是只看一次。
		await expect
			.poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
			.toBe(true);
	}
	// 继续编辑：关闭弹窗，修改还在；顶栏的「保存被拦截」可以重新打开弹窗。
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(nodeCard(page, "sub_ping").getByText("always")).toBeVisible();
	await page.getByRole("button", { name: "保存被拦截" }).click();
	await expect(dialog).toBeVisible();

	await dialog.getByRole("button", { name: "采用服务端" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(nodeCard(page, "report")).toBeVisible();
	await expect(nodeCard(page, "sub_ping")).toHaveCount(0);
	await expect(page.getByText("v2", { exact: true })).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	// 本地草稿已删除：刷新后仍是最新版本。
	await page.reload();
	await expect(nodeCard(page, "report")).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();
	expect((await headOf(controlPlane, id)).number).toBe(2);
});

test("保存冲突：把本地修改另存为新场景，原场景不受影响", async ({ page, controlPlane, clock }) => {
	const { id, dialog } = await conflictOnSave(page, controlPlane, clock);
	const name = dialog.getByRole("textbox", { name: "新场景名称" });
	await expect(name).toHaveValue("日终数据处理（我的修改）");
	await name.fill("日终数据处理（tester）");
	await dialog.getByRole("button", { name: "保留我的更改" }).click();

	await expect(page.getByRole("heading", { name: "日终数据处理（tester）" })).toBeVisible();
	const copyId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
	expect(copyId).not.toBe(id);
	await expect(page.getByText("v1", { exact: true })).toBeVisible();
	await zoomPastLod(page);
	await expect(nodeCard(page, "sub_ping").getByText("always")).toBeVisible();
	await expect(page.getByText(/^已保存 \d{2}:\d{2}$/)).toBeVisible();

	const copy = await headOf(controlPlane, copyId);
	expect(copy.number).toBe(1);
	expect(copy.document.nodes.find((n) => n.id === "sub_ping")).toMatchObject({ always: true });
	const original = await headOf(controlPlane, id);
	expect(original.number).toBe(2);
	expect(original.document.nodes.map((n) => n.id)).toContain("report");
});
