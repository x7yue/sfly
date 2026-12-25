import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 这里量版面或过渡本身：减少动效时的 0.01ms 过渡会让刚变化就量的值是旧的，所以不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

// 1920×1080 方向的壳层（docs/DESIGN-SYSTEM.md §3.4「壳层与页面几何」，方向 A · Inset Recessed Workspace）：
// 沉底 --background、240 侧栏（<1320px 自动收成 64 图标轨）、8px 外留白里的 16 圆角 bg-card 主画板 + 56 高单行融合顶栏；
// 没有毛玻璃、没有主题切换；七项主导航短名长名、底部入口顺序与权限、焦点环 2px --ring。

const sidebar = (page: Page) => page.getByRole("complementary", { name: "侧边栏" });
const topbar = (page: Page) => page.getByRole("banner");
const nav = (page: Page) => sidebar(page).getByRole("navigation", { name: "主导航" });

/** 把 CSS 变量解析成计算后的颜色。 */
const colorOf = (page: Page, cssVar: string) =>
	page.evaluate((name: string) => {
		const el = document.createElement("div");
		el.style.cssText = `position:fixed;visibility:hidden;background:var(${name})`;
		document.body.appendChild(el);
		const color = getComputedStyle(el).backgroundColor;
		el.remove();
		return color;
	}, cssVar);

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

const boardOf = (page: Page) =>
	page
		.locator("#main")
		.locator("xpath=..")
		.evaluate((el) => {
			const s = getComputedStyle(el);
			const r = el.getBoundingClientRect();
			return {
				radius: s.borderTopLeftRadius,
				background: s.backgroundColor,
				border: s.borderTopWidth,
				x: Math.round(r.x),
				y: Math.round(r.y),
				width: Math.round(r.width),
				height: Math.round(r.height),
			};
		});

/** 壳层的几何：侧栏、主画板（#main 的父层，1px 描边内是顶栏与主区）、顶栏、主区。根元素不滚动、不留滚动条槽，clientWidth 即视口宽。 */
const shellBox = async (page: Page) => {
	const raw = await page.evaluate(() => {
		const q = (s: string) => document.querySelector(s) as HTMLElement | null;
		const box = (el: HTMLElement | null) => {
			if (!el) throw new Error("壳层元素不在");
			const b = el.getBoundingClientRect();
			return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] as const;
		};
		const main = q("#main");
		return {
			clientWidth: document.documentElement.clientWidth,
			aside: box(q('aside[aria-label="侧边栏"]')),
			board: box(main?.parentElement ?? null),
			header: box(q("header")),
			main: box(main),
		};
	});
	return raw;
};

test("1440×900：侧栏 240、8px 外留白、主画板 16 圆角 bg-card、56 高融合顶栏；没有毛玻璃", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	const g = await shellBox(page);
	expect(g.aside).toEqual([8, 8, 240, 884]);
	// 8px 外留白 + 8px 间距：主画板从 x = 8 + 240 + 8 起，右边留 8
	expect(g.board[0]).toBe(256);
	expect(g.board[1]).toBe(8);
	expect(g.board[2]).toBe(g.clientWidth - 256 - 8);
	expect(g.board[3]).toBe(884);
	// 顶栏贴主画板（1px 描边内）：56 高
	expect(g.header[1]).toBe(9);
	expect(g.header[3]).toBe(56);
	expect(g.header[0]).toBe(257);
	expect(g.main[0]).toBe(257);
	expect(g.main[2]).toBe(g.board[2] - 2);
	expect(g.main[1]).toBeGreaterThanOrEqual(9 + 56); // 顶栏下可能有登录来源提示条（16 高）
	const board = await boardOf(page);
	expect(board).toMatchObject({
		radius: "16px",
		background: await colorOf(page, "--card"),
		border: "1px",
		x: 256,
		y: 8,
	});
	// 沉底是 background；侧栏、顶栏都是实体表面，没有 backdrop-filter
	expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
		await colorOf(page, "--background"),
	);
	for (const el of [sidebar(page), topbar(page), page.locator("#main").locator("xpath=..")]) {
		expect(await el.evaluate((node) => getComputedStyle(node).backdropFilter)).toBe("none");
	}
	// 不再有玻璃类与主题属性
	expect(await page.locator(".glass-surface").count()).toBe(0);
	expect(await page.evaluate(() => document.documentElement.hasAttribute("data-theme"))).toBe(
		false,
	);
});

test("1920×1080：侧栏 240、主画板铺满剩余宽度（无 max-w-1360 限宽）、顶栏 56", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	await connectAgent({ name: "agent-a", slots: 2 });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	const g = await shellBox(page);
	expect(g.aside).toEqual([8, 8, 240, 1064]);
	expect(g.board[0]).toBe(256);
	expect(g.board[2]).toBe(g.clientWidth - 256 - 8);
	expect(g.header[3]).toBe(56);
	// 页面不居中限宽：主区里的页面容器与主区同宽（没有旧的 max-w-[1360px]），右侧面板默认 400、上限视口 50%
	await page.goto("/p/default/runs");
	await expect(page.getByRole("heading", { name: "运行记录" }).first()).toBeVisible();
	const width = await page
		.locator("#main > div")
		.first()
		.evaluate((el) => Math.round(el.getBoundingClientRect().width));
	expect(width).toBeGreaterThanOrEqual(g.main[2] - 24);
	void controlPlane;
});

test("主导航七项短名长名、当前项 selection 底 + primary 图标 + 500 foreground；底部入口按 命令面板→用户管理→项目令牌→项目密钥→用户区", async ({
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

	const current = nav(page).locator('[aria-current="page"]');
	await expect(current).toHaveAttribute("aria-label", "Agent 管理");
	const style = await current.evaluate((el) => {
		const s = getComputedStyle(el);
		const icon = getComputedStyle(el.querySelector("svg") as Element);
		return {
			background: s.backgroundColor,
			color: s.color,
			weight: s.fontWeight,
			icon: icon.color,
		};
	});
	expect(style.background).toBe(await colorOf(page, "--selection"));
	expect(style.color).toBe(await colorOf(page, "--foreground"));
	expect(style.weight).toBe("500");
	expect(style.icon).toBe(await colorOf(page, "--primary"));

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

test("窗口窄于 1320 自动收起成 64 图标轨，没有横向溢出；1319 收、1320 展开", async ({ page }) => {
	await page.setViewportSize({ width: 1319, height: 800 });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	await expect(sidebar(page)).toHaveAttribute("data-collapsed", "true");
	let b = await shellBox(page);
	expect(b.aside).toEqual([8, 8, 64, 784]);
	expect(b.board[0]).toBe(8 + 64 + 8);
	expect(b.board[2]).toBe(b.clientWidth - 80 - 8);
	expect(b.header[0]).toBe(b.board[0] + 1);
	expect(b.header[2]).toBe(b.board[2] - 2);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		),
	).toBeLessThanOrEqual(0);

	await page.setViewportSize({ width: 1320, height: 800 });
	await expect(sidebar(page)).not.toHaveAttribute("data-collapsed", /.*/);
	b = await shellBox(page);
	expect(b.aside[2]).toBe(240);
});

test("键盘 Tab 进入侧栏：焦点环 2px --ring 实线、偏移 2px；主导航项可见短名", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/p/default");
	await expect(nav(page)).toBeVisible();
	const ring = await colorOf(page, "--ring");
	// 第一个可聚焦元素是项目切换按钮，第二个是主导航第一项。切换按钮等 GET /auth/me 回来才渲染，
	// 比主导航晚：先等它出现再按 Tab，否则焦点会多走一格。
	await expect(page.getByRole("button", { name: /^切换项目/ })).toBeVisible();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Tab");
	const focused = nav(page).getByRole("link").first();
	await expect(focused).toBeFocused();
	expect(await focused.evaluate(ringStyle)).toEqual({
		visible: true,
		style: "solid",
		width: "2px",
		offset: "2px",
		color: ring,
	});
});
