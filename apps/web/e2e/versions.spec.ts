import type { Page } from "@playwright/test";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import {
	createEditorScenario,
	headOf,
	inspector,
	nodeCard,
	revealNodes,
	zoomPastLod,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box } from "./support";
import { saveSameVersion, saveSecondVersion, showCanvases, twoVersions } from "./versions-support";

// 这里量版面或过渡本身：减少动效时的 0.01ms 过渡会让刚变化就量的值是旧的，所以不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

// 版本历史与对比、恢复、保存冲突（409）。

const versionList = (page: Page) => page.getByRole("list", { name: "版本" });
const versionRow = (page: Page, n: number) =>
	versionList(page)
		.getByRole("listitem")
		.filter({ has: page.getByText(`v${n}`, { exact: true }) });
const pane = (page: Page, n: number) => page.getByRole("region", { name: `版本 ${n}（只读）` });

test("版本历史：时间线列出草稿 / 已发布、作者与时间；默认对比 已发布 v1 → 草稿 v2（字段级并排 diff）；展开画布后并排只读、显示子流程区域，差异节点有标记", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);

	await expect(versionList(page).getByRole("listitem")).toHaveCount(2);
	await expect(versionRow(page, 2)).toContainText("bob");
	await expect(versionRow(page, 2)).toContainText("01-01 08:05");
	await expect(versionRow(page, 2)).toContainText("草稿");
	await expect(versionRow(page, 2)).toContainText("5 处变更待发布");
	await expect(versionRow(page, 1)).toContainText("tester");
	await expect(versionRow(page, 1)).toContainText("01-01 08:00");
	await expect(versionRow(page, 1)).toContainText("已发布");
	await expect(versionRow(page, 1)).toContainText("首个版本");

	// 选中最新草稿：selection 实底 + primary 描边，卡片 352×78（设计稿 76 + VersionTag 统一到 24 高多出 2）；未选中的是 card 底。
	const card2 = versionRow(page, 2).getByRole("button");
	await expect(card2).toHaveAttribute("aria-current", "true");
	await expect(card2).toHaveCSS("background-color", "rgb(36, 38, 58)");
	await expect(card2).toHaveCSS("border-top-color", "rgb(124, 140, 255)");
	const card1 = versionRow(page, 1).getByRole("button");
	await expect(card1).not.toHaveAttribute("aria-current", /.*/);
	await expect(card1).toHaveCSS("background-color", "rgb(14, 17, 22)");
	const card = await box(card2);
	expect(Math.round(card.width)).toBe(352);
	expect(Math.round(card.height)).toBe(78);

	// 页头：标题固定「版本历史」，副题写场景名、草稿、已发布与总数；主按钮「发布 v2」。
	await expect(page.getByRole("heading", { level: 1, name: "版本历史" })).toBeVisible();
	await expect(
		page.getByText("日终数据处理 · 当前 v2 草稿 · 已发布 v1 · 共 2 个版本"),
	).toBeVisible();
	const publish = page.getByRole("button", { name: "发布 v2" });
	await expect(publish).toBeEnabled();
	await publish.click();
	const publishDialog = page.getByRole("dialog", { name: "发布 v2" });
	await expect(publishDialog).toContainText("控制面没有单独的发布动作");
	await expect(publishDialog).toContainText("v2 已经是当前最新版本，运行会直接使用它。");
	await publishDialog
		.locator('[data-slot="dialog-footer"]')
		.getByRole("button", { name: "关闭" })
		.click();
	await expect(publishDialog).toHaveCount(0);

	const diff = page.getByRole("region", { name: "差异" });
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v1 已发布 → v2 草稿");
	await expect(diff).toContainText("5 处变更 · 3 个节点 · 由 bob 保存于 01-01 08:05");
	await expect(diff).toContainText("v1 已发布");
	await expect(diff).toContainText("v2 草稿");
	const rows = diff.getByRole("list", { name: "字段差异" }).getByRole("listitem");
	await expect(rows).toHaveCount(5);
	const row = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });
	// 字段级并排 diff：旧值在 del 里（secondary 底），新值在 ins 里（selection 底 + primary 描边 + primary 字），两个值框 30 高。
	const url = row("fetch · 参数 url");
	await expect(url.locator("del")).toHaveText("https://example.test/snap");
	await expect(url.locator("ins")).toHaveText("https://example.test/v2");
	await expect(url.locator("del")).toHaveCSS("height", "30px");
	await expect(url.locator("ins")).toHaveCSS("height", "30px");
	await expect(url.locator("del")).toHaveCSS("background-color", "rgb(20, 23, 29)");
	await expect(url.locator("ins")).toHaveCSS("background-color", "rgb(36, 38, 58)");
	await expect(url.locator("ins")).toHaveCSS("border-top-color", "rgb(124, 140, 255)");
	await expect(url.locator("ins")).toHaveCSS("color", "rgb(124, 140, 255)");
	await expect(row("新增节点").locator("ins")).toHaveText("report（包节点）");
	await expect(row("新增节点").locator("del")).toHaveText("—");
	await expect(row("删除节点").locator("del")).toHaveText("sub_ping（包节点）");
	await expect(row("删除节点").locator("ins")).toHaveText("—");
	await expect(row("新增连线").locator("ins")).toHaveText("ping → report");
	await expect(row("删除连线").locator("del")).toHaveText("sub_entry → sub_ping");

	// 回滚入口在 diff 面板底部：「回滚到 v1」，旁边的提示说明会新建版本、不覆盖当前版本。
	await expect(diff.getByRole("button", { name: "回滚到 v1" })).toBeVisible();
	await expect(diff).toContainText("回滚会以 v1 为基准新建 v3 草稿，不覆盖 v2。");

	await showCanvases(page);
	const a = pane(page, 1);
	const b = pane(page, 2);
	await expect(a).toBeVisible();
	await expect(b).toBeVisible();
	// 默认视口 1920×1080 落在 2xl：对照画布上下分屏，v1 在上、v2 在下，两块一样宽（见下面「1920 宽下对照画布上下分屏」）。
	const boxA = await box(a);
	const boxB = await box(b);
	expect(boxB.y).toBeGreaterThan(boxA.y + boxA.height);
	expect(Math.round(boxB.width)).toBe(Math.round(boxA.width));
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
	// 上下分屏后下方的 v2 画布在首屏之外：先把它滚进视口，鼠标拖拽才落在节点上。
	const fetch = b.locator('[data-node-id="fetch"]');
	const ping = b.locator('[data-node-id="ping"]');
	await fetch.scrollIntoViewIfNeeded();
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

	// 点时间线里的版本 1：它是最早的版本，没有更早的可对比，只显示它自己（URL 记 ?b=1）。
	await card1.click();
	await expect(page).toHaveURL(new RegExp(`/orchestrations/${id}/versions\\?b=1$`));
	await expect(card1).toHaveAttribute("aria-current", "true");
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v1 已发布");
	await expect(diff).toContainText("由 tester 保存于 01-01 08:00");
	await expect(diff).toContainText("这是最早的版本，没有更早的版本可以对比。");
	await expect(diff.getByRole("list", { name: "字段差异" })).toHaveCount(0);
	await expect(diff.getByRole("button", { name: /回滚到/ })).toHaveCount(0);
	await expect(pane(page, 2)).toHaveCount(0);
	await expect(pane(page, 1)).toBeVisible();
	await expect(page.getByRole("button", { name: "查看画布" })).toHaveAttribute(
		"aria-expanded",
		"true",
	);

	// 任意两个版本仍可直接打开：?a=2&b=1 对比 v2 → v1。
	await page.goto(`/orchestrations/${id}/versions?a=2&b=1`);
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v2 草稿 → v1 已发布");
	await expect(diff.getByRole("list", { name: "字段差异" })).toBeVisible();
	await showCanvases(page);
	await expect(pane(page, 1).locator('[data-node-id="sub_ping"]')).toHaveAttribute(
		"data-mark",
		"added",
	);
});

test("打开版本页：首屏是版本时间线和完整的字段差异，画布收起；面板固定 600 高、小差异不在里面滚；键盘能展开、收起画布（#813）", async ({
	page,
	controlPlane,
	clock,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);

	const diff = page.getByRole("region", { name: "差异" });
	const list = diff.getByRole("list", { name: "字段差异" });
	await expect(list).toContainText("https://example.test/v2");
	// diff 面板固定 600 高（含顶部按节点筛选的 chip）；5 行小差异不出现内部滚动，整块都在首屏里。
	expect(Math.round((await box(diff)).height)).toBe(600);
	const shown = await box(diff);
	expect(shown.y + shown.height).toBeLessThanOrEqual(800);
	expect(
		await list.evaluate((el) => {
			const scroller = el.parentElement;
			return scroller ? scroller.scrollHeight - scroller.clientHeight : -1;
		}),
	).toBe(0);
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
	// 缩小视图（data-lod=true）里卡片右上角的小字隐藏，差异标记仍在，屏幕上 12px。默认视口 1920×1080 下
	// 对照画布上下分屏、每块占满整行，打开时适配缩放够大（data-lod=false）；点「缩小」到只留关键信息再量，
	// 每点一次等这块画布的缩放动画停下。
	const settle = async () => {
		await expect
			.poll(() => b.locator(".react-flow__renderer").evaluate((el) => "__transition" in el))
			.toBe(false);
	};
	while ((await b.getAttribute("data-lod")) !== "true") {
		await b.getByRole("button", { name: "缩小" }).click();
		await settle();
	}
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

test("Diff 顶部按节点筛选：chip 列出每个节点的变更数和「其他变更」，点哪个只看哪一组，换版本回到「全部」", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	const diff = page.getByRole("region", { name: "差异" });
	const chips = diff.getByRole("group", { name: "按节点筛选差异" });
	await expect(chips.getByRole("button")).toHaveText([
		/^全部\s*5$/,
		/^report\s*1$/,
		/^sub_ping\s*1$/,
		/^fetch\s*1$/,
		/^其他变更\s*2$/,
	]);
	await expect(chips.getByRole("button", { name: /^全部/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	const rows = diff.getByRole("list", { name: "字段差异" }).getByRole("listitem");
	await expect(rows).toHaveCount(5);

	// 只看改动的节点 fetch：只剩「fetch · 参数 url」一行。
	await chips.getByRole("button", { name: /^fetch/ }).click();
	await expect(chips.getByRole("button", { name: /^fetch/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText("fetch · 参数 url");
	await expect(rows.first().locator("ins")).toHaveText("https://example.test/v2");

	// 只看「其他变更」：连线的新增和删除。
	await chips.getByRole("button", { name: /^其他变更/ }).click();
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText("新增连线");
	await expect(rows.nth(1)).toContainText("删除连线");

	// 换版本回到「全部」，别的版本的 chip 计数跟着变。
	await versionRow(page, 1).getByRole("button").click();
	await expect(page.getByRole("group", { name: "按节点筛选差异" })).toHaveCount(0);
	await expect(diff.getByRole("list", { name: "字段差异" })).toHaveCount(0);
});

test("1920 宽下对照画布上下分屏、每块画布占满整行宽度，节点在可读缩放里（不再是缩小的缩略图）", async ({
	page,
	controlPlane,
	clock,
}) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	await showCanvases(page);
	const a = pane(page, 1);
	const b = pane(page, 2);
	await expect(a.locator('[data-node-id="fetch"]')).toBeVisible();
	await expect(b.locator('[data-node-id="report"]')).toBeVisible();
	const boxA = await box(a);
	const boxB = await box(b);
	// 上 A 下 B，两块一样高，各占整行宽度（远宽于并排时的一半）。
	expect(boxB.y).toBeGreaterThan(boxA.y + boxA.height);
	expect(Math.round(boxB.width)).toBe(Math.round(boxA.width));
	expect(boxA.width).toBeGreaterThan(1200);
	// 画布不再落在缩小视图：data-lod=false，缩放不小于可读阈值，也能看到卡片第二行的小字。
	await expect(a).toHaveAttribute("data-lod", "false");
	await expect(b).toHaveAttribute("data-lod", "false");
	const zoom = await a.evaluate((el) =>
		Number.parseFloat(getComputedStyle(el).getPropertyValue("--canvas-zoom")),
	);
	expect(zoom).toBeGreaterThanOrEqual(0.65);
});

test("回滚旧版本：确认后用它的内容生成一个新版本，历史版本不变", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	// 旧的「恢复版本」收进了 diff 面板底部：时间线卡片里没有行内按钮。
	await expect(versionList(page).getByRole("button", { name: /恢复|回滚/ })).toHaveCount(0);

	const diff = page.getByRole("region", { name: "差异" });
	await diff.getByRole("button", { name: "回滚到 v1" }).click();
	const dialog = page.getByRole("dialog", { name: "回滚到版本 1" });
	await expect(dialog).toContainText(
		"用版本 1（tester · 01-01 08:00）的内容生成新的版本 3。历史版本保持不变。",
	);
	// 危险操作是描边样式：透明底 + danger 描边和文字，不用实心红（docs/design/iris/M4-spec/SPEC.md 的 5.8「Modal 与危险确认」）。
	const confirm = dialog.getByRole("button", { name: "回滚为版本 3" });
	await expect(confirm).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	await expect(confirm).toHaveCSS("border-top-color", "rgb(255, 122, 120)");
	await expect(confirm).toHaveCSS("color", "rgb(255, 122, 120)");
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(versionList(page).getByRole("listitem")).toHaveCount(2);

	await diff.getByRole("button", { name: "回滚到 v1" }).click();
	await dialog.getByRole("button", { name: "回滚为版本 3" }).click();
	await expect(page.getByText("已用版本 1 的内容生成版本 3")).toBeVisible();
	await expect(versionList(page).getByRole("listitem")).toHaveCount(3);
	await expect(versionRow(page, 3)).toContainText("tester");
	await expect(versionRow(page, 3)).toContainText("草稿");
	// v3 是草稿，相对已发布的 v2 有 5 处变更待发布。
	await expect(versionRow(page, 3)).toContainText("5 处变更待发布");
	await expect(versionRow(page, 2)).toContainText("已发布");
	// 回滚后对比回滚出的版本与原版本：内容相同。
	await expect(page).toHaveURL(/a=1&b=3/);
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v1 已发布 → v3 草稿");
	await expect(diff).toContainText("与 v1 内容相同");
	// v3 和已发布的 v2 不同，所以「发布 v3」可用（虽然它和被回滚的 v1 内容相同）。
	await expect(page.getByRole("button", { name: "发布 v3" })).toBeEnabled();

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
	// 放大后把节点挪出检查器面板，免得点击被检查器挡住。
	await revealNodes(page, [nodeCard(page, "sub_ping")]);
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

test("草稿与已发布版本内容相同：diff 写「与已发布版本一致」、没有字段差异，「发布 v2」不可点", async ({
	page,
	controlPlane,
	clock,
}) => {
	const id = await createEditorScenario(controlPlane);
	clock.advance(5 * 60_000);
	await saveSameVersion(controlPlane, id, "bob");
	await page.goto(`/orchestrations/${id}/versions`);

	await expect(versionList(page).getByRole("listitem")).toHaveCount(2);
	await expect(versionRow(page, 2)).toContainText("bob");
	await expect(versionRow(page, 2)).toContainText("草稿");
	await expect(versionRow(page, 2)).toContainText("与已发布版本一致");
	await expect(versionRow(page, 1)).toContainText("首个版本");

	const diff = page.getByRole("region", { name: "差异" });
	await expect(diff.getByRole("heading", { level: 2 })).toHaveText("v1 已发布 → v2 草稿");
	await expect(diff).toContainText("没有变更 · 由 bob 保存于 01-01 08:05");
	await expect(diff).toContainText("与已发布版本一致");
	await expect(diff.getByRole("list", { name: "字段差异" })).toHaveCount(0);
	// 没有差异时发布按钮禁用并说明原因。
	const publish = page.getByRole("button", { name: "发布 v2" });
	await expect(publish).toBeDisabled();
	await expect(publish).toHaveAttribute("title", "与已发布版本一致，没有待发布的变更");
});
