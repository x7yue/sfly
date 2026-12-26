import { chromium } from "@playwright/test";
import { expect, test } from "./fixtures";
import { box, createScenario, publishPackage, scenarioUsing } from "./support";

// 通用组件：弹窗、通知、菜单、提示、表格、页头、复制（docs/DESIGN-SYSTEM.md §5「组件清单」「通知与横幅」）。

test("弹窗输入过内容后点遮罩不关闭、Esc 照常关闭；没输入过时点遮罩就关闭；说明是 13px 正文", async ({
	page,
}) => {
	await page.goto("/orchestrations");
	await expect(page.getByRole("heading", { name: "场景编排" })).toBeVisible();
	const dialog = page.getByRole("dialog", { name: "新建场景" });

	await page.keyboard.press("n");
	await expect(dialog).toBeVisible();
	await page.mouse.click(10, 10);
	await expect(dialog).toBeHidden();

	await page.keyboard.press("n");
	await dialog.getByLabel("名称").fill("写了一半的场景");
	await page.mouse.click(10, 10);
	await expect(dialog).toBeVisible();
	await expect(dialog.getByLabel("名称")).toHaveValue("写了一半的场景");
	const description = dialog.locator('[data-slot="dialog-description"]');
	await expect(description).toHaveCSS("font-size", "13px");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("弹窗内容变高时按钮行仍在弹窗里看得见；弹窗描边与菜单同一档", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "压测", scenarioUsing("agent-a"));
	await page.setViewportSize({ width: 1280, height: 720 });
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "压测" }).getByLabel("更多操作").click();
	const menu = page.getByRole("menu");
	const menuBorder = await menu.evaluate((el) => getComputedStyle(el).borderTopColor);
	await page.getByRole("menuitem", { name: /运行通知/ }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await expect(dialog).toHaveCSS("border-top-color", menuBorder);

	await dialog
		.getByRole("textbox")
		.last()
		.evaluate((el) => {
			(el as HTMLElement).style.height = "420px";
		});
	const save = dialog.getByRole("button", { name: "保存" });
	const panel = await box(dialog);
	const button = await box(save);
	expect(button.y + button.height).toBeLessThanOrEqual(panel.y + panel.height);
	expect(panel.y + panel.height).toBeLessThanOrEqual(720);
	await save.click({ trial: true });
});

test("归档之后焦点落到下一张卡片；最后一张也归档后焦点回到页面标题", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "甲", scenarioUsing("agent-a"));
	await createScenario(controlPlane, "乙", scenarioUsing("agent-a"));
	await page.goto("/orchestrations");
	const cards = page.locator("article[data-list-item]");
	await expect(cards).toHaveCount(2);
	const [first, second] = await cards.evaluateAll((all) => all.map((a) => a.ariaLabel ?? ""));

	const archive = async (name: string) => {
		await page.getByRole("article", { name }).getByLabel("更多操作").focus();
		await page.keyboard.press("Enter");
		await page.getByRole("menuitem", { name: /归档/ }).focus();
		await page.keyboard.press("Enter");
		const confirm = page.getByRole("dialog", { name: `归档「${name}」？` });
		await confirm.getByRole("button", { name: "归档", exact: true }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("article", { name })).toBeHidden();
	};

	await archive(first ?? "");
	const next = page.getByRole("article", { name: second }).locator("[data-list-primary]");
	await expect(next).toBeFocused();

	await archive(second ?? "");
	await expect(page.getByRole("heading", { name: "场景编排", level: 1 })).toBeFocused();
});

test("带「撤销」的通知在底部居中（SPEC 5.7：离底 28）、不自动消失，Alt+T 跳过去用键盘撤销；撤销之后通知消失时焦点不会被抢回进去之前的元素", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "甲", scenarioUsing("agent-a"));
	await createScenario(controlPlane, "乙", scenarioUsing("agent-a"));
	await page.goto("/orchestrations");
	await expect(page.locator("article[data-list-item]")).toHaveCount(2);
	await page.getByRole("article", { name: "乙" }).getByLabel("更多操作").click();
	await page.getByRole("menuitem", { name: /归档/ }).click();
	await page
		.getByRole("dialog", { name: "归档「乙」？" })
		.getByRole("button", { name: "归档", exact: true })
		.click();

	const toasts = page.getByRole("region", { name: /通知/ }).locator("[data-sonner-toast]");
	const archived = toasts.filter({ hasText: "已归档「乙」" });
	await expect(archived).toBeVisible();
	const viewport = page.viewportSize() ?? { width: 0, height: 0 };
	// SPEC 5.7：底部居中、离底 28（sonner 的 offset={{ bottom: 28 }}）。横向中心对准视口中心，底边离视口底 28。
	// 通知出现时要滑进来（200ms 的位移），量到的是滑动中的位置：等它停稳（横向、离底都在 1px 以内）。
	await expect
		.poll(
			async () => {
				const at = await box(archived);
				const dx = Math.abs(at.x + at.width / 2 - viewport.width / 2);
				const gap = Math.abs(viewport.height - (at.y + at.height) - 28);
				return { dx: dx <= 1 ? 0 : Math.round(dx), gap: gap <= 1 ? 0 : Math.round(gap) };
			},
			{ message: "通知停稳后在底部居中、离底 28" },
		)
		.toEqual({ dx: 0, gap: 0 });
	await expect(archived.getByRole("button", { name: "关闭通知" })).toBeVisible();
	// biome-ignore lint/plugin/e2e-fixed-wait: 带「撤销」的通知不自动消失：断言的是等过普通通知（2.2 秒 + 退场 0.15 秒，SPEC 5.7）与警告（4.4 秒）的时长它仍在，没有发生的事无从等起
	await page.waitForTimeout(5_000);
	await expect(archived).toBeVisible();

	// 归档之后焦点落到「甲」的链接；从它出发按 Alt+T 进入通知区域，通知容器（sonner）记下「甲」。
	await expect(
		page.getByRole("article", { name: "甲" }).locator("[data-list-primary]"),
	).toBeFocused();
	await page.keyboard.press("Alt+t");
	const undo = archived.getByRole("button", { name: "撤销" });
	for (let i = 0; i < 4 && !(await undo.evaluate((el) => el === document.activeElement)); i++) {
		await page.keyboard.press("Tab");
	}
	await expect(undo).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("article", { name: "乙" })).toBeVisible();

	// 焦点所在的「撤销」通知被移走了，之后用户去了别处。
	await expect(archived).toHaveCount(0);
	const more = page.getByRole("article", { name: "乙" }).getByLabel("更多操作");
	await more.focus();
	// 「已恢复」也消失、通知区域卸载：焦点留在用户去的地方，不被拉回「甲」。
	await expect(toasts).toHaveCount(0);
	await expect(more).toBeFocused();
});

// 用 `Control+b` 收起侧边栏来制造渲染：`AppShell.tsx` 的 `{!collapsed && …}` 在收起时真的把子节点从 DOM 里增删
// （项目切换的名字、导航计数、命令面板快捷键提示、用户区名字与角色），老代码那个只看 `childList` 的 MutationObserver 才收得到。
// 哪天侧边栏不再这样增删子节点，这条就失去鉴别力，换成手动往 `document.body` 上 append 再 remove 一个节点。
test("从通知区域点空白离开之后，页面再渲染一次也不会让通知列表再收到 focus", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "甲", scenarioUsing("agent-a"));
	await createScenario(controlPlane, "乙", scenarioUsing("agent-a"));
	await page.goto("/orchestrations");
	await expect(page.locator("article[data-list-item]")).toHaveCount(2);
	await page.getByRole("article", { name: "乙" }).getByLabel("更多操作").click();
	await page.getByRole("menuitem", { name: /归档/ }).click();
	await page
		.getByRole("dialog", { name: "归档「乙」？" })
		.getByRole("button", { name: "归档", exact: true })
		.click();
	await expect(
		page
			.getByRole("region", { name: /通知/ })
			.locator("[data-sonner-toast]")
			.filter({ hasText: "已归档「乙」" }),
	).toBeVisible();

	// 数通知列表收到多少次 focus：它每拿到一次焦点，读屏就把「通知（Alt+T 跳到这里）」读一遍。
	await page.evaluate(() => {
		const probe = window as unknown as { toastFocus: number };
		probe.toastFocus = 0;
		document.addEventListener(
			"focus",
			(event) => {
				if ((event.target as Element | null)?.closest?.("[data-sonner-toaster]"))
					probe.toastFocus += 1;
			},
			true,
		);
	});
	const focusCount = () =>
		page.evaluate(() => (window as unknown as { toastFocus: number }).toastFocus);

	// 焦点在 body 上按 Alt+T 进入通知区域；再点页面空白，焦点回到 body。
	const main = await page.locator("#main").boundingBox();
	if (!main) throw new Error("找不到主区域");
	const blank = { x: main.x + 24, y: main.y + main.height - 24 };
	await page.mouse.click(blank.x, blank.y);
	await page.keyboard.press("Alt+t");
	await expect(page.locator("[data-sonner-toaster]")).toBeFocused();
	await page.mouse.click(blank.x, blank.y);
	await expect(page.locator("body")).toBeFocused();

	// 之后任意一次渲染（收起侧边栏）都不该再把焦点在通知列表上闪一下。
	await page.evaluate(() => {
		(window as unknown as { toastFocus: number }).toastFocus = 0;
	});
	await page.keyboard.press("Control+b");
	await expect(page.getByRole("complementary", { name: "侧边栏" })).toHaveAttribute(
		"data-collapsed",
		"true",
	);
	expect(await focusCount()).toBe(0);
	await expect(page.locator("[data-sonner-toaster]")).not.toBeFocused();
});

test("下拉菜单的禁用项不降整项透明度，原因读得清；菜单不是模态，打开时页面照常可滚动", async ({
	page,
	controlPlane,
}) => {
	await createScenario(controlPlane, "压测");
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "压测" }).getByLabel("更多操作").click();
	await expect(page.getByRole("menu")).toBeVisible();
	expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe("hidden");
	const item = page.getByRole("menuitem", { name: /版本历史/ });
	await expect(item).toHaveCSS("opacity", "1");
});

test("列表表格的表头吸在页面主区域顶端；表头不加粗", async ({ page, controlPlane }) => {
	for (const name of ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"]) {
		await createScenario(controlPlane, `场景-${name}`);
	}
	await page.setViewportSize({ width: 1280, height: 400 });
	await page.goto("/orchestrations?view=table");
	const table = page.getByRole("table", { name: "场景列表" });
	await expect(table.getByRole("row")).toHaveCount(9);
	const head = table.getByRole("columnheader", { name: "场景" });
	await expect(head).toHaveCSS("font-weight", "400");
	const main = page.locator("#main");
	// 列表页头与筛选栏（Wave 3A 收成带边框的两行卡片）把表格又往下推了一截：滚 260 时表头离吸顶位置还差 8px；
	// 滚 400 越过初始偏移，表头已吸在 #main 顶端（实测 scrollTop=400 时表头与 #main 顶边都在 81）。
	await main.evaluate((el) => el.scrollTo(0, 400));
	const [mainTop, headTop] = await Promise.all([
		main.evaluate((el) => el.getBoundingClientRect().top),
		head.evaluate((el) => el.getBoundingClientRect().top),
	]);
	expect(Math.round(headTop)).toBe(Math.round(mainTop));
});

test("页头有没有右侧按钮，标题都在同一高度", async ({ page, connectAgent }) => {
	await connectAgent({ name: "agent-a" });
	const top = async (path: string, title: string) => {
		await page.goto(path);
		const heading = page.getByRole("heading", { name: title, level: 1 });
		await expect(heading).toBeVisible();
		return (await box(heading)).y;
	};
	expect(await top("/agents", "Agent 管理")).toBe(await top("/packages", "节点包管理"));
});

test("提示在相邻按钮之间切换时新提示直接出现，不与旧提示叠着做淡入淡出", async ({ page }) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理", level: 1 })).toBeVisible();
	await page.keyboard.press("Control+b");
	await expect(page.getByRole("complementary", { name: "侧边栏" })).toHaveAttribute(
		"data-collapsed",
		"true",
	);
	const nav = page.getByRole("navigation", { name: "主导航" });
	const links = nav.getByRole("link");
	await links.nth(0).hover();
	const tips = page.locator('[data-slot="tooltip-content"]');
	await expect(tips).toHaveCount(1);
	await links.nth(1).hover();
	const instant = tips.and(page.locator("[data-instant]")).last();
	await expect(instant).toBeVisible();
	await expect(instant).toHaveCSS("transition-property", "none");
	await expect(tips).toHaveCount(1);
});

test("内网用 http 访问（没有 Clipboard API）时，复制按钮照样把文字写进剪贴板", async ({
	controlPlane,
}) => {
	const port = new URL(controlPlane.httpUrl).port;
	const browser = await chromium.launch({
		// direct://：不走系统代理。macOS 上 Chromium 跟随系统代理，sfly.test 不是回环地址，请求会发给代理，
		// 代理解析不了它（502），host-resolver-rules 的映射也不再起作用。
		args: ["--host-resolver-rules=MAP sfly.test 127.0.0.1", "--proxy-server=direct://"],
	});
	try {
		const context = await browser.newContext();
		await context.addCookies([
			{
				name: "sfly_login",
				value: await controlPlane.users.loginCookie(),
				url: `http://sfly.test:${port}`,
				httpOnly: true,
				sameSite: "Lax",
			},
		]);
		const insecure = await context.newPage();
		await insecure.goto(`http://sfly.test:${port}/agents`);
		expect(
			await insecure.evaluate(() => [window.isSecureContext, "clipboard" in navigator]),
		).toEqual([false, false]);
		const block = insecure.locator('[data-slot="code-block"]');
		const command = (await block.locator("pre").textContent()) ?? "";
		expect(command).not.toBe("");
		await block.getByRole("button", { name: "复制" }).click();
		await expect(insecure.getByText("已复制到剪贴板")).toBeVisible();

		const reader = await browser.newContext({ permissions: ["clipboard-read"] });
		const page = await reader.newPage();
		await page.goto(controlPlane.httpUrl);
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
	} finally {
		await browser.close();
	}
});
