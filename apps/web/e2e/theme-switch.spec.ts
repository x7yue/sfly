import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/**
 * 主题切换入口与持久化（issue #1401；docs/design/iris/M4-spec/SPEC.md 的 8.5、THEMES.md）：
 *   - 入口在侧栏账号菜单「主题 ▸」（D-01），不在画布上；
 *   - 5 套主题：中文名 + 色板小样；默认极简白；`data-theme` 与 localStorage `sfly.theme` 同步（D-02 的接缝）；
 *   - 刷新保持，React 挂载前内联脚本已经套好主题（不闪）；非法 / 缺失值回落 zinc，zinc ≡ 无属性；
 *   - role="menuitemradio" + aria-checked；↑↓ 移动、Enter 选中、Esc 关子菜单把焦点还给「主题」触发项；
 *   - 切换只改颜色：圆角 / 字体 / 动效 token 与账号按钮的尺寸、圆角不变。
 */

const THEME_LABELS = [
	{
		id: "zinc",
		name: "极简白",
		bg: "rgb(9, 9, 11)",
		swatch: ["rgb(9, 9, 11)", "rgb(17, 17, 19)", "rgb(250, 250, 250)"],
	},
	{
		id: "iris",
		name: "鸢尾紫",
		bg: "rgb(11, 11, 16)",
		swatch: ["rgb(11, 11, 16)", "rgb(19, 19, 27)", "rgb(136, 123, 255)"],
	},
	{
		id: "aurora",
		name: "极光青",
		bg: "rgb(7, 21, 27)",
		swatch: ["rgb(7, 21, 27)", "rgb(11, 30, 38)", "rgb(95, 215, 211)"],
	},
	{
		id: "ember",
		name: "余烬琥珀",
		bg: "rgb(18, 14, 10)",
		swatch: ["rgb(18, 14, 10)", "rgb(26, 20, 16)", "rgb(242, 156, 54)"],
	},
	{
		id: "lime",
		name: "石墨青柠",
		bg: "rgb(12, 13, 16)",
		swatch: ["rgb(12, 13, 16)", "rgb(20, 22, 26)", "rgb(188, 233, 85)"],
	},
] as const;

const accountTrigger = (page: Page) =>
	page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name: "tester" });

const themeTrigger = (page: Page) => page.getByRole("menuitem", { name: "主题" });

const radio = (page: Page, name: string) =>
	page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) });

const htmlTheme = (page: Page) =>
	page.evaluate(() => document.documentElement.getAttribute("data-theme"));

const bodyBackground = (page: Page) =>
	page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const storedTheme = (page: Page) => page.evaluate(() => localStorage.getItem("sfly.theme"));

async function openThemeMenu(page: Page) {
	await accountTrigger(page).click();
	await expect(themeTrigger(page)).toBeVisible();
	await themeTrigger(page).hover();
	await expect(radio(page, "极简白")).toBeVisible();
}

async function selectTheme(page: Page, name: string) {
	if (!(await radio(page, name).isVisible())) {
		if (!(await themeTrigger(page).isVisible())) await accountTrigger(page).click();
		await themeTrigger(page).hover();
	}
	await radio(page, name).click();
	await expect(radio(page, name)).toBeHidden();
	// 选完整个账号菜单会关掉（closeOnClick）：等它完全卸掉，下一次才不会悬停到正在退场的「主题」上。
	await expect(themeTrigger(page)).toHaveCount(0);
}

/** 非颜色 token 与账号按钮的几何：切换主题前后必须完全一样。 */
function nonColorSnapshot(page: Page) {
	return page.evaluate(() => {
		const root = getComputedStyle(document.documentElement);
		const trigger = document.querySelector(
			'[role="complementary"] button[aria-label="tester"]',
		) as HTMLElement | null;
		const rect = trigger?.getBoundingClientRect();
		return {
			rXs: root.getPropertyValue("--r-xs").trim(),
			rMd: root.getPropertyValue("--r-md").trim(),
			rLg: root.getPropertyValue("--r-lg").trim(),
			rPill: root.getPropertyValue("--r-pill").trim(),
			fontSans: root.getPropertyValue("--font-sans").trim(),
			fontMono: root.getPropertyValue("--font-mono").trim(),
			durFast: root.getPropertyValue("--dur-fast").trim(),
			durBase: root.getPropertyValue("--dur-base").trim(),
			easePop: root.getPropertyValue("--ease-pop").trim(),
			bodyFont: getComputedStyle(document.body).fontFamily,
			bodySize: getComputedStyle(document.body).fontSize,
			triggerRadius: trigger ? getComputedStyle(trigger).borderRadius : "",
			triggerBox: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
		};
	});
}

test.describe("主题切换（#1401）", () => {
	test("账号菜单「主题 ▸」：5 套主题中文名 + 色板小样，默认极简白；选择即切换、只改颜色", async ({
		page,
	}) => {
		await page.goto("/");
		await expect(accountTrigger(page)).toBeVisible();
		// 入口在账号菜单里，页面上（画布区）没有常驻的配色胶囊
		await expect(themeTrigger(page)).toBeHidden();
		await expect(page.getByRole("button", { name: /配色/ })).toHaveCount(0);

		expect(await htmlTheme(page)).toBeNull();
		expect(await bodyBackground(page)).toBe("rgb(9, 9, 11)");
		const before = await nonColorSnapshot(page);

		await openThemeMenu(page);
		const radios = page.getByRole("menuitemradio");
		await expect(radios).toHaveCount(5);
		for (const { name } of THEME_LABELS) {
			await expect(radio(page, name)).toBeVisible();
		}
		for (const { id, name } of THEME_LABELS) {
			await expect(radio(page, name), name).toHaveAttribute(
				"aria-checked",
				id === "zinc" ? "true" : "false",
			);
		}
		// 每项有三枚色板小样（底 / 面 / 主操作色），颜色来自所属主题而不是当前主题
		for (const { id, swatch } of THEME_LABELS) {
			const chips = page.locator(`[data-swatch="${id}"] [data-swatch-color]`);
			await expect(chips).toHaveCount(3);
			const colors = await chips.evaluateAll((els) =>
				els.map((el) => getComputedStyle(el).backgroundColor),
			);
			expect(colors, id).toEqual([...swatch]);
		}

		// 点选后立即切换：data-theme、localStorage、页面底色；非颜色 token 与几何不变
		for (const { id, name, bg } of THEME_LABELS.slice(1)) {
			await selectTheme(page, name);
			expect(await htmlTheme(page), name).toBe(id);
			expect(await storedTheme(page), name).toBe(id);
			expect(await bodyBackground(page), name).toBe(bg);
			expect(await nonColorSnapshot(page), name).toEqual(before);
		}

		// 切回默认：移除 data-theme（≡ zinc），存储记 zinc
		await selectTheme(page, "极简白");
		expect(await htmlTheme(page)).toBeNull();
		expect(await storedTheme(page)).toBe("zinc");
		expect(await bodyBackground(page)).toBe("rgb(9, 9, 11)");
		expect(await nonColorSnapshot(page)).toEqual(before);

		// 菜单的 aria-checked 跟着当前主题
		await openThemeMenu(page);
		await expect(radio(page, "极简白")).toHaveAttribute("aria-checked", "true");
		for (const { name } of THEME_LABELS.slice(1)) {
			await expect(radio(page, name)).toHaveAttribute("aria-checked", "false");
		}
	});

	test("刷新后保持所选主题；React 挂载前内联脚本已套用 data-theme（不闪）", async ({ page }) => {
		await page.goto("/");
		await expect(accountTrigger(page)).toBeVisible();
		await selectTheme(page, "余烬琥珀");
		expect(await htmlTheme(page)).toBe("ember");

		// 正常刷新：还是余烬琥珀，菜单勾选它
		await page.reload();
		await expect(accountTrigger(page)).toBeVisible();
		expect(await htmlTheme(page)).toBe("ember");
		expect(await bodyBackground(page)).toBe("rgb(18, 14, 10)");
		await openThemeMenu(page);
		await expect(radio(page, "余烬琥珀")).toHaveAttribute("aria-checked", "true");
		await expect(radio(page, "极简白")).toHaveAttribute("aria-checked", "false");

		// 不闪：拦掉模块脚本，React 根本没挂载；样式与主题属性仍是余烬琥珀
		await page.route("**/assets/*.js", (route) => route.abort());
		try {
			await page.reload({ waitUntil: "domcontentloaded" });
			expect(
				await page.locator("#app").evaluate((el) => el.childElementCount),
				"React 没有挂载",
			).toBe(0);
			expect(await htmlTheme(page)).toBe("ember");
			expect(await bodyBackground(page)).toBe("rgb(18, 14, 10)");
		} finally {
			await page.unroute("**/assets/*.js");
		}
		await page.reload();
		await expect(accountTrigger(page)).toBeVisible();
		expect(await htmlTheme(page)).toBe("ember");
	});

	test("非法或缺失的 sfly.theme 回落极简白；zinc ≡ 不写 data-theme", async ({ page }) => {
		await page.goto("/");
		await expect(accountTrigger(page)).toBeVisible();
		for (const value of ["solarized", "IRIS", "iris ", "", "zince"]) {
			await page.evaluate((v) => localStorage.setItem("sfly.theme", v), value);
			await page.reload();
			await expect(accountTrigger(page)).toBeVisible();
			expect(await htmlTheme(page), JSON.stringify(value)).toBeNull();
			expect(await bodyBackground(page), JSON.stringify(value)).toBe("rgb(9, 9, 11)");
		}
		await page.evaluate(() => localStorage.removeItem("sfly.theme"));
		await page.reload();
		await expect(accountTrigger(page)).toBeVisible();
		expect(await htmlTheme(page)).toBeNull();
		expect(await bodyBackground(page)).toBe("rgb(9, 9, 11)");
		await openThemeMenu(page);
		await expect(radio(page, "极简白")).toHaveAttribute("aria-checked", "true");
		await page.keyboard.press("Escape");
		await page.keyboard.press("Escape");
		// data-theme="zinc" 与无属性同样解析到 :root 极简白
		await page.evaluate(() => document.documentElement.setAttribute("data-theme", "zinc"));
		expect(await bodyBackground(page)).toBe("rgb(9, 9, 11)");
	});

	test("键盘可操作：↑↓ 移动、Enter 选中并更新 aria-checked；Esc 关子菜单把焦点还给「主题」，再 Esc 回账号钮", async ({
		page,
	}) => {
		await page.goto("/");
		await expect(accountTrigger(page)).toBeVisible();

		const active = () =>
			page.evaluate(() => {
				const el = document.activeElement as HTMLElement | null;
				return { role: el?.getAttribute("role") ?? "", text: el?.textContent?.trim() ?? "" };
			});
		const activeRadio = async () => {
			const a = await active();
			return a.role === "menuitemradio" ? a.text : "";
		};
		const focusThemeTrigger = async () => {
			const onTrigger = async () => {
				const a = await active();
				return a.role === "menuitem" && a.text.startsWith("主题");
			};
			for (let i = 0; i < 10 && !(await onTrigger()); i++) {
				await page.keyboard.press("ArrowDown");
			}
			expect(await onTrigger(), "焦点应移到「主题」项").toBe(true);
		};
		const openSubmenuByKeyboard = async () => {
			await focusThemeTrigger();
			await page.keyboard.press("ArrowRight");
			await expect(radio(page, "极简白")).toBeVisible();
			await expect.poll(activeRadio, "焦点应进入子菜单第一项").toContain("极简白");
		};

		// 键盘打开账号菜单
		await accountTrigger(page).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("menu").first()).toBeVisible();
		await openSubmenuByKeyboard();

		// ↑↓ 在选项间移动（不改变选中项）
		await page.keyboard.press("ArrowDown");
		await expect.poll(activeRadio).toContain("鸢尾紫");
		await page.keyboard.press("ArrowDown");
		await expect.poll(activeRadio).toContain("极光青");
		await page.keyboard.press("ArrowUp");
		await expect.poll(activeRadio).toContain("鸢尾紫");
		expect(await htmlTheme(page)).toBeNull();

		// Esc：只关子菜单，焦点回到「主题」触发项，父菜单还开着
		await page.keyboard.press("Escape");
		await expect(radio(page, "极简白")).toBeHidden();
		await expect(themeTrigger(page)).toBeFocused();
		await expect(page.getByRole("menu").first()).toBeVisible();

		// 再 Esc：关父菜单，焦点回到账号按钮
		await page.keyboard.press("Escape");
		await expect(themeTrigger(page)).toBeHidden();
		await expect(accountTrigger(page)).toBeFocused();

		// 键盘选择：打开子菜单 → ↓ 到鸢尾紫 → Enter
		await page.keyboard.press("Enter");
		await expect(page.getByRole("menu").first()).toBeVisible();
		await openSubmenuByKeyboard();
		await page.keyboard.press("ArrowDown");
		await expect.poll(activeRadio).toContain("鸢尾紫");
		await page.keyboard.press("Enter");
		expect(await htmlTheme(page)).toBe("iris");
		expect(await storedTheme(page)).toBe("iris");
		await expect(radio(page, "极简白")).toBeHidden();

		// aria-checked 跟着选中项
		await openThemeMenu(page);
		await expect(radio(page, "鸢尾紫")).toHaveAttribute("aria-checked", "true");
		await expect(radio(page, "极简白")).toHaveAttribute("aria-checked", "false");
		await expect(radio(page, "极光青")).toHaveAttribute("aria-checked", "false");
	});
});

test.describe("账号偏好持久化（#1424，D-02）", () => {
	test("登录后切到鸢尾紫写回账号：全新浏览器上下文（空 localStorage）登录同一用户自动生效、刷新不回落；切回极简白后新上下文回落无 data-theme", async ({
		page,
		browser,
		controlPlane,
	}) => {
		await page.goto("/");
		await expect(accountTrigger(page)).toBeVisible();
		// 等首次拉回账号偏好（干净账号是 zinc，同时写进本地缓存）再切，免得和第一次切换赛跑。
		await expect.poll(() => storedTheme(page)).toBe("zinc");

		const putFor = (theme: string) =>
			page.waitForResponse(
				(response) =>
					response.url().endsWith("/api/auth/me/preferences") &&
					response.request().method() === "PUT" &&
					(response.request().postDataJSON() as { theme?: string } | null)?.theme === theme,
			);
		const persisted = async () => {
			const response = await page.request.get("/api/auth/me/preferences", {
				headers: { "sec-fetch-site": "same-origin" },
			});
			expect(response.ok()).toBe(true);
			return ((await response.json()) as { theme: string }).theme;
		};
		/** 全新的浏览器上下文：空 localStorage，用同一用户（tester）的登录 Cookie 进入控制台。 */
		const openFreshContext = async () => {
			const ctx = await browser.newContext({
				viewport: { width: 1440, height: 900 },
				locale: "zh-CN",
				colorScheme: "dark",
			});
			await ctx.addCookies([
				{
					name: "sfly_login",
					value: await controlPlane.users.loginCookie(),
					url: controlPlane.httpUrl,
					httpOnly: true,
					sameSite: "Lax",
				},
			]);
			const freshPage = await ctx.newPage();
			await freshPage.goto(controlPlane.httpUrl);
			const trigger = freshPage
				.getByRole("complementary", { name: "侧边栏" })
				.getByRole("button", { name: "tester" });
			await expect(trigger).toBeVisible();
			return { ctx, freshPage };
		};

		// 上下文 1：切到鸢尾紫，PUT 写回账号偏好并落库。
		const toIris = putFor("iris");
		await selectTheme(page, "鸢尾紫");
		expect((await toIris).ok()).toBe(true);
		expect(await htmlTheme(page)).toBe("iris");
		await expect.poll(persisted).toBe("iris");

		// 上下文 2：空 localStorage，登录同一用户后账号偏好自动生效，刷新也不回落。
		const second = await openFreshContext();
		try {
			await expect(second.freshPage.locator("html")).toHaveAttribute("data-theme", "iris");
			expect(await storedTheme(second.freshPage)).toBe("iris");
			await second.freshPage.reload();
			await expect(second.freshPage.locator("html")).toHaveAttribute("data-theme", "iris");
			expect(await storedTheme(second.freshPage)).toBe("iris");
			expect(await bodyBackground(second.freshPage)).toBe("rgb(11, 11, 16)");
		} finally {
			await second.ctx.close();
		}

		// 上下文 1：切回默认极简白（zinc），同样写回账号。
		const toZinc = putFor("zinc");
		await selectTheme(page, "极简白");
		expect((await toZinc).ok()).toBe(true);
		expect(await htmlTheme(page)).toBeNull();
		await expect.poll(persisted).toBe("zinc");

		// 上下文 3：全新的空 localStorage，登录同一用户后回落 zinc（不写 data-theme 属性）。
		const third = await openFreshContext();
		try {
			await expect.poll(() => storedTheme(third.freshPage)).toBe("zinc");
			expect(await htmlTheme(third.freshPage)).toBeNull();
			await third.freshPage.reload();
			await expect(
				third.freshPage
					.getByRole("complementary", { name: "侧边栏" })
					.getByRole("button", { name: "tester" }),
			).toBeVisible();
			expect(await htmlTheme(third.freshPage)).toBeNull();
			expect(await bodyBackground(third.freshPage)).toBe("rgb(9, 9, 11)");
		} finally {
			await third.ctx.close();
		}
	});
});
