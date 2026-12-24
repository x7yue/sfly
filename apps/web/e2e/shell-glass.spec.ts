import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// Iris 夜航玻璃舱壳层（#1398，Iris SPEC 第 4.2–4.4 与 7.6 节，REVIEW C-02、C-06、D-08、D-11）：
// 248 侧栏（可收 68）+ 60 顶栏 + 12 留白，玻璃面与降级实底、七项主导航、底部入口顺序与权限、窄屏自动收起、焦点环。

const sidebar = (page: Page) => page.getByRole("complementary", { name: "侧边栏" });
const topbar = (page: Page) => page.getByRole("banner");
const nav = (page: Page) => sidebar(page).getByRole("navigation", { name: "主导航" });
const glassStyle = (el: Element) => {
	const s = getComputedStyle(el);
	return { background: s.backgroundColor, backdrop: s.backdropFilter, border: s.borderTopWidth };
};
const degradeStyle = (el: Element) => {
	const s = getComputedStyle(el);
	return {
		background: s.backgroundColor,
		backdrop: s.backdropFilter,
		border: s.borderTopColor,
		shadow: s.boxShadow,
	};
};
const ringStyle = (el: Element) => {
	const s = getComputedStyle(el);
	return {
		visible: el.matches(":focus-visible"),
		style: s.outlineStyle,
		width: s.outlineWidth,
		offset: s.outlineOffset,
		color: s.outlineColor,
	};
};

const box = async (page: Page) => {
	const [aside, header, main] = await Promise.all([
		sidebar(page).boundingBox(),
		topbar(page).boundingBox(),
		page.locator("#main").boundingBox(),
	]);
	if (!aside || !header || !main) throw new Error("壳层元素没有几何信息");
	const r = (n: number) => Math.round(n);
	return {
		aside: [r(aside.x), r(aside.y), r(aside.width), r(aside.height)],
		header: [r(header.x), r(header.y), r(header.width), r(header.height)],
		mainLeft: r(main.x),
		mainTop: r(main.y),
	};
};

/** 把 CSS 变量解析成计算后的颜色（不写死主题色值，换主题也成立）。 */
const colorOf = (page: Page, cssVar: string) =>
	page.evaluate((name: string) => {
		const el = document.createElement("div");
		el.style.cssText = `position:fixed;visibility:hidden;background:var(${name})`;
		document.body.appendChild(el);
		const color = getComputedStyle(el).backgroundColor;
		el.remove();
		return color;
	}, cssVar);

test("1440×900：侧栏 248、顶栏 60、留白 12；玻璃面用 glass-72 / glass-60 与 20px 模糊", async ({
	page,
}) => {
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	expect(await box(page)).toEqual({
		aside: [12, 12, 248, 876],
		header: [272, 12, 1156, 60],
		mainLeft: 272,
		mainTop: 84,
	});
	const aside = await sidebar(page).evaluate(glassStyle);
	const header = await topbar(page).evaluate(glassStyle);
	expect(aside).toEqual({
		background: await colorOf(page, "--glass-72"),
		backdrop: "blur(20px) saturate(1.4)",
		border: "1px",
	});
	expect(header).toEqual({
		background: await colorOf(page, "--glass-60"),
		backdrop: "blur(20px) saturate(1.4)",
		border: "1px",
	});
});

test("减少透明（prefers-reduced-transparency: reduce）时玻璃面退回 raised-2 实底 + border + shadow-card", async ({
	page,
	context,
}) => {
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	const raised2 = await colorOf(page, "--raised-2");
	const border = await colorOf(page, "--border");
	const cdp = await context.newCDPSession(page);
	await cdp.send("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
	});
	const card = await page.evaluate(() => {
		const el = document.createElement("div");
		el.style.cssText = "position:fixed;visibility:hidden;box-shadow:var(--shadow-card)";
		document.body.appendChild(el);
		const shadow = getComputedStyle(el).boxShadow;
		el.remove();
		return shadow;
	});
	for (const el of [sidebar(page), topbar(page)]) {
		await expect
			.poll(() => el.evaluate(degradeStyle))
			.toEqual({
				background: raised2,
				backdrop: "none",
				border,
				shadow: `rgba(255, 255, 255, 0.05) 0px 1px 0px 0px inset, ${card}`,
			});
	}
	await cdp.send("Emulation.setEmulatedMedia", { features: [] });
});

test("主导航七项短名长名、当前项 selection 底 + accent-hover 图标 + 500 fg-1；底部入口按 命令面板→用户管理→项目令牌→项目密钥→用户区", async ({
	page,
}) => {
	await page.goto("/p/default/agents");
	await expect(nav(page)).toBeVisible();
	const links = nav(page).getByRole("link");
	await expect(links).toHaveCount(7);
	await expect(links).toHaveText([
		"工作台",
		"场景",
		"运行",
		"Agent",
		"节点包",
		"飞书机器人",
		"文档",
	]);
	for (const [label, name] of [
		["工作台", "控制台"],
		["场景", "场景编排"],
		["运行", "运行记录"],
		["Agent", "Agent 管理"],
		["节点包", "节点包管理"],
		["飞书机器人", "飞书机器人"],
		["文档", "开发文档"],
	] as const) {
		const link = nav(page).getByRole("link", { name, exact: true });
		await expect(link).toHaveText(label);
	}
	// 上面已经逐项核对过短名与可访问名称。

	const current = nav(page).locator('[aria-current="page"]');
	await expect(current).toHaveAttribute("aria-label", "Agent 管理");
	const styleOf = (el: Element) => {
		const s = getComputedStyle(el);
		const icon = getComputedStyle(el.querySelector("svg") as Element);
		return {
			background: s.backgroundColor,
			color: s.color,
			weight: s.fontWeight,
			icon: icon.color,
		};
	};
	const style = await current.evaluate(styleOf);
	expect(style.background).toBe(await colorOf(page, "--selection"));
	expect(style.color).toBe(await colorOf(page, "--fg-1"));
	expect(style.weight).toBe("500");
	expect(style.icon).toBe(await colorOf(page, "--accent-hover"));

	// 底部入口顺序（REVIEW C-02 + #1411 方案 A：命令面板 → 用户管理 → 项目令牌 → 项目密钥 → 用户区）；
	// 测试账号是平台管理员 + 项目管理员：用户管理、项目令牌、项目密钥都在。
	const order = ["命令面板", "用户管理", "项目令牌", "项目密钥", "tester"];
	const tops: number[] = [];
	for (const name of order) {
		const item = sidebar(page).getByRole(
			name === "命令面板" || name === "tester" ? "button" : "link",
			{
				name: new RegExp(name),
			},
		);
		await expect(item).toHaveCount(1);
		tops.push((await item.boundingBox())?.y ?? Number.NaN);
	}
	expect(tops).toEqual([...tops].sort((a, b) => a - b));
});

test("管理入口只给有权限的人：普通成员看不到用户管理，只能读的人看不到项目密钥", async ({
	page,
	context,
	controlPlane,
}) => {
	await signInAs(context, controlPlane, { login: "editor", role: "editor" });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	await expect(sidebar(page).getByRole("link", { name: "用户管理" })).toHaveCount(0);
	await expect(sidebar(page).getByRole("link", { name: "项目令牌" })).toHaveCount(0);
	await expect(sidebar(page).getByRole("link", { name: "项目密钥" })).toHaveCount(0);
	await expect(sidebar(page).getByRole("button", { name: /editor/ })).toBeVisible();

	await signInAs(context, controlPlane, { login: "reader", role: "read_only" });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	await expect(sidebar(page).getByRole("link", { name: "项目令牌" })).toHaveCount(0);
	await expect(sidebar(page).getByRole("link", { name: "项目密钥" })).toHaveCount(0);
	await expect(sidebar(page).getByRole("link", { name: "用户管理" })).toHaveCount(0);
});

test("宽度低于 1180 自动收起成 68 轨道，主区从 x=92 起，没有横向溢出", async ({ page }) => {
	await page.setViewportSize({ width: 1100, height: 800 });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	expect(await sidebar(page).getAttribute("data-collapsed")).toBe("true");
	const b = await box(page);
	expect(b.aside[2]).toBe(68);
	expect(b.mainLeft).toBe(92);
	expect(b.header[0]).toBe(92);
	expect(b.header[2]).toBe(1100 - 92 - 12);
	const overflow = await page.evaluate(() => ({
		page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
	}));
	expect(overflow.page).toBeLessThanOrEqual(0);
});

test("键盘 Tab 进入侧栏：焦点环 2px focus 实线、偏移 2px；主导航项可见短名", async ({ page }) => {
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	const focus = await colorOf(page, "--focus");
	// 第一个可聚焦元素是项目切换按钮，第二个是主导航第一项。
	await page.keyboard.press("Tab");
	await page.keyboard.press("Tab");
	const focused = nav(page).getByRole("link").first();
	await expect(focused).toBeFocused();
	expect(await focused.evaluate(ringStyle)).toEqual({
		visible: true,
		style: "solid",
		width: "2px",
		offset: "2px",
		color: focus,
	});
});
