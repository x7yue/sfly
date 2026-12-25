import type { Page } from "@playwright/test";
import { createEditorScenario, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";

// 这里量版面或过渡本身：减少动效时的 0.01ms 过渡会让刚变化就量的值是旧的，所以不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

/**
 * 同心圆角（docs/DESIGN-SYSTEM.md §3.3）：每个有圆角的非胶囊元素找最近的圆角祖先，
 * 落在祖先的角区里（距两条相邻边都 < R_outer）时，内层圆角 ≤ max(4, R_outer − 内缩距离)。
 * 胶囊与圆形（rounded-full）豁免；浮层（absolute / fixed 定位的检查器、小地图、工具条）不参与内层公式。
 * 全部用运行时的 getComputedStyle 与几何量算，不靠源码正则。
 */
const cornerViolations = (page: Page) =>
	page.evaluate(() => {
		const out: string[] = [];
		for (const el of Array.from(document.querySelectorAll("body *"))) {
			const c = getComputedStyle(el);
			const r = parseFloat(c.borderTopLeftRadius);
			if (!(r > 0 && r < 9000)) continue;
			if (c.position === "fixed" || c.position === "absolute") continue;
			let anc: HTMLElement | null = el.parentElement;
			let floating = false;
			while (anc) {
				const as = getComputedStyle(anc);
				if (as.position === "absolute" || as.position === "fixed") floating = true;
				const ar = parseFloat(as.borderTopLeftRadius);
				if (ar > 0 && ar < 9000) break;
				anc = anc.parentElement;
			}
			if (!anc || floating) continue;
			const ac = getComputedStyle(anc);
			const R = parseFloat(ac.borderTopLeftRadius);
			if (!(R > 0 && R < 9000)) continue;
			const ab = anc.getBoundingClientRect();
			const eb = el.getBoundingClientRect();
			if (eb.width === 0 || ab.width === 0) continue;
			// 内缩量从外层的 padding 边缘算（外层 1px 描边不计入同心半径）
			const l = eb.left - ab.left - (parseFloat(ac.borderLeftWidth) || 0);
			const t = eb.top - ab.top - (parseFloat(ac.borderTopWidth) || 0);
			const rr = ab.right - eb.right - (parseFloat(ac.borderRightWidth) || 0);
			const b = ab.bottom - eb.bottom - (parseFloat(ac.borderBottomWidth) || 0);
			const insets: number[] = [];
			if (t < R && l < R) insets.push(Math.max(t, l));
			if (t < R && rr < R) insets.push(Math.max(t, rr));
			if (b < R && l < R) insets.push(Math.max(b, l));
			if (b < R && rr < R) insets.push(Math.max(b, rr));
			if (insets.length === 0) continue;
			const inset = Math.min(...insets);
			const expected = Math.max(4, R - inset);
			if (r > expected + 0.5) {
				out.push(
					`${el.tagName.toLowerCase()}[${el.getAttribute("data-slot") ?? ""}] r=${r} > ${expected}（外层 ${anc.tagName.toLowerCase()}[${anc.getAttribute("data-slot") ?? ""}] R=${R}，内缩 ${Math.round(inset)}）`,
				);
			}
		}
		return [...new Set(out)];
	});

/** 元素的计算圆角（px）、内边距与最近的圆角祖先（隔着的无圆角包装的 padding 也累加进去）。 */
const rounded = (page: Page, selector: string) =>
	page
		.locator(selector)
		.first()
		.evaluate((el) => {
			const s = getComputedStyle(el);
			const box = el.getBoundingClientRect();
			let anc = el.parentElement;
			let gap = 0;
			while (anc) {
				const as = getComputedStyle(anc);
				if (parseFloat(as.borderTopLeftRadius) > 0) break;
				gap += Math.min(parseFloat(as.paddingTop), parseFloat(as.paddingLeft));
				anc = anc.parentElement;
			}
			const as = anc ? getComputedStyle(anc) : null;
			return {
				r: parseFloat(s.borderTopLeftRadius),
				pad: Math.min(parseFloat(s.paddingTop), parseFloat(s.paddingLeft)),
				width: Math.round(box.width),
				parentR: as ? parseFloat(as.borderTopLeftRadius) : Number.NaN,
				parentPad: as
					? Math.min(parseFloat(as.paddingTop), parseFloat(as.paddingLeft)) + gap
					: Number.NaN,
			};
		});

test("壳层与侧栏：侧栏 16、内边距 12 → 导航行 / 底部行 / 项目切换 4；主画板 16 包住 56 顶栏，页面无角区越界", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default");
	await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();

	const aside = await rounded(page, 'aside[aria-label="侧边栏"]');
	expect(aside).toMatchObject({ r: 16, pad: 12, width: 240 });
	const navRow = await rounded(page, 'nav[aria-label="主导航"] a');
	expect(navRow).toMatchObject({ r: 4, parentR: 16, parentPad: 12 });
	expect(navRow.r).toBe(Math.max(4, navRow.parentR - navRow.parentPad));

	const trigger = await rounded(page, 'aside[aria-label="侧边栏"] button[aria-expanded]');
	expect(trigger).toMatchObject({ r: 4, parentR: 16, parentPad: 12 });

	// 窄屏自动收成 64 图标轨，圆角链不变
	await page.setViewportSize({ width: 1100, height: 800 });
	await expect(page.locator('aside[aria-label="侧边栏"]')).toHaveAttribute(
		"data-collapsed",
		"true",
	);
	expect((await rounded(page, 'aside[aria-label="侧边栏"]')).width).toBe(64);
	expect(await cornerViolations(page)).toEqual([]);
});

test("顶栏 56 高、主画板 16、面板 16 与侧栏 4 同页无越界", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	const topbar = await page.getByRole("banner").evaluate((el) => {
		const s = getComputedStyle(el);
		return { height: Math.round(el.getBoundingClientRect().height), border: s.borderBottomWidth };
	});
	expect(topbar).toEqual({ height: 56, border: "1px" });
	const board = await page
		.locator("#main")
		.locator("xpath=..")
		.evaluate((el) => {
			const s = getComputedStyle(el);
			return { r: parseFloat(s.borderTopLeftRadius), bg: s.backgroundColor };
		});
	expect(board).toEqual({ r: 16, bg: "rgb(14, 17, 22)" });
	expect((await rounded(page, "#main section.overflow-clip")).r).toBe(16);
	await expect.poll(() => cornerViolations(page)).toEqual([]);
});

test("菜单：浮层 16、内边距 8 → 菜单行 8（16 − 8）；浮层内角区不越界", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default");
	await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
	await page
		.getByRole("complementary", { name: "侧边栏" })
		.getByRole("button", { name: "tester" })
		.click();
	await expect(page.getByRole("menuitem", { name: "个人令牌" })).toBeVisible();
	const popup = await rounded(page, '[role="menu"]');
	expect(popup).toMatchObject({ r: 16, pad: 8 });
	const row = await rounded(page, '[role="menuitem"]');
	expect(row).toMatchObject({ r: 8, parentR: 16, parentPad: 8 });
	expect(row.r).toBe(Math.max(4, row.parentR - row.parentPad));
	expect(await cornerViolations(page)).toEqual([]);
});

test("命令面板：浮层 24、输入行 56、列表内边距 8、结果行 8；浮层不越界", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default");
	await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette).toBeVisible();
	// 面板放大进场：等它到 640 再量，不然量到的是动画中间值。
	await expect
		.poll(() => rounded(page, '[data-slot="dialog-content"]').then((s) => s.width))
		.toBe(640);
	const surface = await rounded(page, '[data-slot="dialog-content"]');
	expect(surface).toMatchObject({ r: 24, pad: 0, width: 640 });
	expect(
		await palette
			.locator('[data-slot="command-input-wrapper"]')
			.evaluate((el) => Math.round(el.getBoundingClientRect().height)),
	).toBe(56);
	const list = await rounded(page, '[data-slot="command-list"]');
	expect(list).toMatchObject({ pad: 8 });
	const option = await rounded(page, '[data-slot="command-item"]');
	expect(option.r).toBe(8);
	expect(option.r).toBeLessThanOrEqual(Math.max(4, surface.r - list.pad));
	expect(await cornerViolations(page)).toEqual([]);
});

test("弹窗：浮层 20、内边距 24，右上角关闭按钮 4（贴角内缩 16 → 20 − 16 = 4）；表单控件 8 不受角区约束", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default/orchestrations");
	await page.getByRole("button", { name: "新建场景" }).first().click();
	const dialog = page.getByRole("dialog", { name: "新建场景" });
	await expect(dialog).toBeVisible();
	// 弹窗从 scale .96 放大进场（160ms）：等它到 640 再量，不然量到的是动画中间值（新建场景带说明，宽弹窗 640）。
	await expect
		.poll(() => rounded(page, '[data-slot="dialog-content"]').then((s) => s.width))
		.toBe(640);
	const surface = await rounded(page, '[data-slot="dialog-content"]');
	expect(surface).toMatchObject({ r: 20, pad: 24, width: 640 });
	expect((await rounded(page, '[data-slot="dialog-close"]')).r).toBe(4);
	expect((await rounded(page, '[data-slot="dialog-content"] input')).r).toBe(8);
	await expect.poll(() => cornerViolations(page)).toEqual([]);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("文档目录：目录卡 16、内边距 12 → 目录项 4（16 − 12），与侧栏行同一档", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/docs");
	await expect(page.getByRole("navigation", { name: "文档目录" })).toBeVisible();
	expect(await rounded(page, 'nav[aria-label="文档目录"]')).toMatchObject({ r: 16, pad: 12 });
	expect(await rounded(page, 'nav[aria-label="文档目录"] a')).toMatchObject({
		r: 4,
		parentR: 16,
		parentPad: 12,
	});
	await expect.poll(() => cornerViolations(page)).toEqual([]);
});

test("编排画布：节点卡 16、检查器浮层 20、凹槽 surface-inset，整页无角区越界", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	await connectAgent({ name: "agent-a", slots: 2 });
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	const well = await page.locator("[data-canvas-well]").evaluate((el) => {
		const s = getComputedStyle(el);
		return { bg: s.backgroundColor, radius: parseFloat(s.borderTopLeftRadius) };
	});
	expect(well).toEqual({ bg: "rgb(10, 12, 16)", radius: 0 });
	const card = await nodeCard(page, "fetch").evaluate((el) => {
		const s = getComputedStyle(el);
		return { r: parseFloat(s.borderTopLeftRadius), pad: parseFloat(s.paddingLeft) };
	});
	expect(card).toEqual({ r: 16, pad: 12 });

	await nodeCard(page, "fetch").click();
	const inspector = page.getByRole("complementary", { name: "检查器" });
	await expect(inspector).toBeVisible();
	expect((await rounded(page, 'aside[class*="rounded-xl"]')).r).toBe(20);
	await expect.poll(() => cornerViolations(page)).toEqual([]);
});

test("启动页（工作台、运行记录、节点包、飞书机器人、场景列表）整页无角区越界", async ({
	page,
	connectAgent,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await connectAgent({ name: "agent-a", slots: 2 });
	for (const path of [
		"/p/default",
		"/p/default/runs",
		"/p/default/packages",
		"/p/default/feishu-bots",
		"/p/default/orchestrations",
	]) {
		await page.goto(path);
		await expect(page.locator("#main")).toBeVisible();
		await expect.poll(() => cornerViolations(page), { message: path }).toEqual([]);
	}
});
