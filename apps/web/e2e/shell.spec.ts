import { expect, test } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";

// 应用外壳：侧边栏、面包屑、命令面板、快捷键面板、没有登录时去登录页、焦点管理、样式分层与字体。

const sidebar = (page: import("@playwright/test").Page) =>
	page.getByRole("navigation", { name: "主导航" });
const breadcrumb = (page: import("@playwright/test").Page) =>
	page.getByRole("navigation", { name: "面包屑" });

test("侧边栏在七个一级页面之间切换，当前页高亮，面包屑跟随；飞书机器人在节点包管理和开发文档之间（#1413 D-11 方案 A）", async ({
	page,
}) => {
	await page.goto("/");
	await expect(breadcrumb(page)).toHaveText(/控制台/);

	for (const [label, url] of [
		["控制台", /\/p\/default$/],
		["场景编排", /\/p\/default\/orchestrations$/],
		["运行记录", /\/p\/default\/runs$/],
		["Agent 管理", /\/p\/default\/agents$/],
		["节点包管理", /\/p\/default\/packages$/],
		["飞书机器人", /\/p\/default\/feishu-bots$/],
		["开发文档", /\/docs$/],
	] as const) {
		await sidebar(page).getByRole("link", { name: label }).click();
		await expect(page).toHaveURL(url);
		await expect(sidebar(page).getByRole("link", { name: label })).toHaveAttribute(
			"aria-current",
			"page",
		);
		await expect(breadcrumb(page).locator('[aria-current="page"]')).toHaveText(label);
	}
});

test("侧边栏主导航项右侧常驻计数（不再悬停换成快捷键），折叠后只剩图标、计数不显示", async ({
	page,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await page.goto("/");
	const agents = sidebar(page).getByRole("link", { name: "Agent 管理" });
	const count = agents.getByTestId("nav-count-Agent 管理");
	await expect(count).toHaveText("1/1");
	await expect(count).toBeVisible();
	await agents.hover();
	await expect(count).toHaveCSS("opacity", "1");
	// 主导航项里不再放跳转快捷键提示（Iris REVIEW C-02：计数常驻，收起时用 tooltip 显示长名）。
	await expect(sidebar(page).locator("kbd")).toHaveCount(0);

	await page.getByRole("button", { name: "折叠侧边栏" }).click();
	await expect(sidebar(page).locator("kbd")).toHaveCount(0);
	await expect(agents.getByTestId("nav-count-Agent 管理")).toHaveCount(0);
});

test("侧边栏可以折叠成一列图标，刷新后保持", async ({ page }) => {
	await page.goto("/agents");
	await page.getByRole("button", { name: "折叠侧边栏" }).click();

	// 侧栏收起时导航项只显示短名（Agent），长名在 tooltip 和可访问名称里。
	const agents = sidebar(page).getByRole("link", { name: "Agent 管理" });
	await expect(agents.getByText("Agent", { exact: true })).toHaveClass(/sr-only/);
	await agents.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText("Agent 管理");

	await page.reload();
	await expect(page.getByRole("button", { name: "展开侧边栏" })).toBeVisible();
	await page.keyboard.press("Control+b");
	await expect(page.getByRole("button", { name: "折叠侧边栏" })).toBeVisible();
	await expect(agents.getByText("Agent", { exact: true })).not.toHaveClass(/sr-only/);
});

test("命令面板：Ctrl K 打开，搜索并跳转到页面或场景", async ({ page, controlPlane }) => {
	const scenarioId = await createScenario(controlPlane, "日终数据处理");
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette).toBeVisible();
	await expect(palette.getByRole("combobox", { name: "命令" })).toBeFocused();
	await page.keyboard.type("节点包");
	await expect(palette.getByRole("option")).toHaveText([/节点包管理/]);
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/packages$/);
	await expect(palette).toBeHidden();

	// 顶栏的全局搜索框已去掉（D-08），命令面板入口是侧栏底部的「命令面板」一行。
	await page
		.getByRole("complementary", { name: "侧边栏" })
		.getByRole("button", { name: /命令面板/ })
		.click();
	await expect(palette.getByRole("combobox", { name: "命令" })).toBeFocused();
	await page.keyboard.type("日终");
	await expect(
		palette.getByRole("group", { name: "场景", exact: true }).getByRole("option"),
	).toHaveText(["日终数据处理"]);
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(new RegExp(`/orchestrations/${scenarioId}$`));
});

test("命令面板：Ctrl K 后马上输入，字落在搜索框里，回车执行匹配的那一条（#280）", async ({
	page,
}) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	// 机器忙的时候一帧可能很长：让每一帧都晚到 300ms，打开面板和下一帧之间按下的键也要进搜索框。
	await page.evaluate(() => {
		const raf = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (callback) =>
			raf(() => {
				setTimeout(() => callback(performance.now()), 300);
			});
	});
	await page.keyboard.press("Control+k");
	await page.keyboard.type("节点包");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/packages$/);
});

test("命令面板刚打开时，输入框的 aria-activedescendant 就指向高亮的那一项；输入停顿后读出匹配到几条结果", async ({
	page,
}) => {
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	const input = palette.getByRole("combobox", { name: "命令" });
	await expect(input).toBeVisible();
	await expect(input).toHaveAttribute("aria-activedescendant", /.+/);
	const current = await input.getAttribute("aria-activedescendant");
	await expect(palette.locator(`[id="${current}"]`)).toHaveAttribute("aria-selected", "true");
	await expect(palette.getByRole("option").first()).toHaveAttribute("aria-selected", "true");

	const status = palette.getByRole("status");
	await expect(status).toBeEmpty();
	await page.keyboard.type("节点包");
	await expect(status).toHaveText("1 条结果");
	await page.keyboard.type("没有这样的命令");
	await expect(status).toHaveText("没有匹配的结果");
});

test("主滚动区预留滚动条槽，页面之间内容宽度不跳；侧栏品牌与当前页面包屑不靠 500 字重", async ({
	page,
}) => {
	await page.goto("/agents");
	await expect(page.locator("#main")).toHaveCSS("scrollbar-gutter", "stable");
	const width = async (path: string) => {
		await page.goto(path);
		await expect(page.locator("#main h1")).toBeVisible();
		return page
			.locator("#main > div")
			.evaluate((el) => Math.round(el.getBoundingClientRect().width));
	};
	expect(await width("/agents")).toBe(await width("/runs"));
	// 原侧栏品牌字「sfly」已去掉；当前项目名（项目切换按钮文字）仍是 600，面包屑当前页仍是 400。
	await expect(
		page
			.getByRole("complementary", { name: "侧边栏" })
			.getByRole("button", { name: /切换项目/ })
			.locator("span.truncate"),
	).toHaveCSS("font-weight", "600");
	await expect(breadcrumb(page).locator('[aria-current="page"]')).toHaveCSS("font-weight", "400");
});

test("命令面板：「运行」分组跳转到最近的运行；「运行场景」打开运行抽屉", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	const scenarioId = await createScenario(controlPlane, "日终数据处理", scenarioUsing("agent-a"));
	const runId = await triggerRun(controlPlane, scenarioId);
	await agent.nextAssign();
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();

	await page.keyboard.press("Control+k");
	await expect(page.getByRole("combobox", { name: "命令" })).toBeFocused();
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await page.keyboard.type(runId.slice(0, 6));
	const runs = palette.getByRole("group", { name: "运行", exact: true });
	await expect(runs.getByRole("option")).toHaveText([
		new RegExp(`${runId.slice(0, 8)}.*日终数据处理`),
	]);
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}(\\?|$)`));

	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.keyboard.press("Control+k");
	await expect(page.getByRole("combobox", { name: "命令" })).toBeFocused();
	await page.keyboard.type("日终");
	const start = palette.getByRole("group", { name: "运行场景" }).getByRole("option");
	await expect(start).toHaveText(["运行「日终数据处理」"]);
	await start.click();
	await expect(palette).toBeHidden();
	const drawer = page.getByRole("dialog", { name: "运行 · 日终数据处理" });
	await expect(drawer.getByRole("list", { name: "触发前检查" })).toBeVisible();
	await expect(page).toHaveURL(/\/agents$/);
});

test("命令面板执行命令：打开快捷键面板", async ({ page }) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.keyboard.press("Control+k");
	await expect(page.getByRole("combobox", { name: "命令" })).toBeFocused();
	await page.keyboard.type("快捷键");
	await page.getByRole("option", { name: /打开快捷键面板/ }).click();
	await expect(page.getByRole("dialog", { name: "命令面板" })).toBeHidden();
	await expect(page.getByRole("dialog", { name: "快捷键" })).toBeVisible();
});

test("快捷键面板（?）列出注册表里的快捷键，列出的跳转快捷键都生效", async ({ page }) => {
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
	await page.keyboard.press("?");
	const panel = page.getByRole("dialog", { name: "快捷键" });
	await expect(panel).toBeVisible();
	const global = panel.getByRole("region", { name: "全局" });
	await expect(global.getByRole("term")).toHaveText([
		"命令面板",
		"快捷键面板",
		"关闭浮层",
		"跳到通知",
		"控制台",
		"场景编排",
		"运行记录",
		"Agent 管理",
		"节点包管理",
		"飞书机器人",
		"开发文档",
		"折叠 / 展开侧边栏",
		"新建场景",
	]);
	await expect(global.getByRole("definition").nth(0)).toHaveText("CtrlK");
	await expect(panel.getByRole("region", { name: "列表页" }).getByRole("term")).toHaveText([
		"下一项",
		"上一项",
		"搜索",
	]);
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();

	for (const [keys, url] of [
		["g a", /\/p\/default\/agents$/],
		["g p", /\/p\/default\/packages$/],
		["g f", /\/p\/default\/feishu-bots$/],
		["g h", /\/docs$/],
		["g r", /\/p\/default\/runs$/],
		["g s", /\/p\/default\/orchestrations$/],
		["g d", /\/p\/default$/],
	] as const) {
		for (const key of keys.split(" ")) await page.keyboard.press(key);
		await expect(page).toHaveURL(url);
	}
});

test("在输入框里打字不会触发单键快捷键", async ({ page, controlPlane }) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.keyboard.press("Control+k");
	await expect(page.getByRole("combobox", { name: "命令" })).toBeFocused();
	await page.keyboard.type("g p ? n");
	await expect(page).toHaveURL(/\/agents$/);
	await expect(page.getByRole("dialog", { name: "快捷键" })).toBeHidden();
	await expect(page.getByRole("dialog", { name: "新建场景" })).toBeHidden();
	await expect(page.getByRole("combobox", { name: "命令" })).toHaveValue("g p ? n");
	await page.keyboard.press("Escape");

	// 04-B：没有任何场景时场景列表只显示空态卡，没有搜索框；先建一个场景。
	await createScenario(controlPlane, "日终数据处理");
	await page.goto("/orchestrations");
	const box = page.getByRole("searchbox", { name: "搜索场景" });
	await expect(box).toBeVisible();
	await page.keyboard.press("/");
	await expect(box).toBeFocused();
	await page.keyboard.type("n j k /");
	await expect(box).toHaveValue("n j k /");
	await expect(box).toBeFocused();
	await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("N 打开新建场景：在页面上打开、在弹窗的输入框里打字不再触发；命令面板里「新建场景」显示这个键", async ({
	page,
}) => {
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.keyboard.press("n");
	const dialog = page.getByRole("dialog", { name: "新建场景" });
	await expect(dialog).toBeVisible();
	const name = dialog.getByRole("textbox", { name: "名称" });
	await expect(name).toBeFocused();
	await page.keyboard.type("n g s ?");
	await expect(name).toHaveValue("n g s ?");
	await expect(page).toHaveURL(/\/agents$/);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette.getByRole("combobox", { name: "命令" })).toBeFocused();
	await expect(palette.getByRole("group", { name: "当前页面" })).toHaveCount(0);
	await expect(palette.getByRole("option", { name: /新建场景/ })).toHaveText(/新建场景N/);
	await page.keyboard.type("新建");
	await page.keyboard.press("Enter");
	await expect(dialog).toBeVisible();
});

test("弹窗锁定焦点，Esc 关闭后焦点回到打开它的按钮", async ({ page }) => {
	await page.goto("/agents");
	const search = page
		.getByRole("complementary", { name: "侧边栏" })
		.getByRole("button", { name: /命令面板/ });
	await search.focus();
	await page.keyboard.press("Enter");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette).toBeVisible();

	// Tab 在弹窗内循环，不会落到背后的页面上。
	for (let i = 0; i < 5; i++) {
		await page.keyboard.press("Tab");
		await expect
			.poll(() => palette.evaluate((el) => el.contains(document.activeElement)))
			.toBe(true);
	}

	await page.keyboard.press("Escape");
	await expect(palette).toBeHidden();
	await expect(search).toBeFocused();

	// 侧栏的「快捷键」按钮已去掉（REVIEW 默认：从 ? 或命令面板进入）；从命令面板打开快捷键面板，
	// 关闭后两个浮层都收起。
	await page.keyboard.press("Control+k");
	await page.keyboard.type("快捷键");
	await page.getByRole("option", { name: /打开快捷键面板/ }).click();
	const panel = page.getByRole("dialog", { name: "快捷键" });
	await expect(panel).toBeVisible();
	await panel.getByRole("button", { name: "关闭" }).click();
	await expect(panel).toBeHidden();
	await expect(palette).toBeHidden();
});

test.describe("没有登录时", () => {
	const ADMIN = { loginName: "root", password: "admin-password-1", displayName: "管理员" };
	test.use({ loginAs: null, controlPlaneOptions: { initialAdmin: ADMIN } });

	test("打开任何页面都换到登录页（redirect 是原来的地址），登录之后回到原来的页面；登录页、初始化页本身不跳", async ({
		page,
	}) => {
		await page.goto("/agents");
		await expect(page).toHaveURL(/\/login\?/);
		expect(new URL(page.url()).searchParams.get("redirect")).toBe("/p/default/agents");
		await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();
		// 没有弹窗，也没有应用外壳（侧边栏）。
		await expect(page.getByRole("dialog")).toBeHidden();
		await expect(sidebar(page)).toBeHidden();

		await page.getByLabel("登录名").fill(ADMIN.loginName);
		await page.getByLabel("密码").fill(ADMIN.password);
		await page.getByRole("button", { name: "登录" }).click();
		await expect(page).toHaveURL(/\/agents$/);
		await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();

		// 登录页、初始化页本身：问过身份（没有登录）之后仍停在原处，不带 redirect 再跳一次。
		await page.context().clearCookies();
		for (const [path, heading] of [
			["/login", "登录"],
			["/setup", "已经初始化过了"],
		] as const) {
			const asked = page.waitForResponse((response) => response.url().endsWith("/api/auth/me"));
			await page.goto(path);
			expect((await asked).status()).toBe(401);
			await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
			await expect(page).toHaveURL(new RegExp(`${path}$`));
		}
	});
});

test("样式都在设计体系声明的 CSS layer 里（没有按页面的旧样式层），字体随前端打包、不请求外部资源", async ({
	page,
	baseURL,
}) => {
	const external: string[] = [];
	page.on("request", (req) => {
		if (!req.url().startsWith(baseURL ?? "")) external.push(req.url());
	});
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();

	const unlayered = await page.evaluate(() =>
		[...document.styleSheets].flatMap((sheet) =>
			[...sheet.cssRules]
				.filter((rule) => rule instanceof CSSStyleRule || rule instanceof CSSMediaRule)
				.map((rule) => rule.cssText.slice(0, 80)),
		),
	);
	expect(unlayered).toEqual([]);

	// 所有层都在 app.css 声明的顺序里（docs/DESIGN-SYSTEM.md §4「CSS layer」）：MVP 的 legacy 层已删除。
	// properties 是 Tailwind v4 自己的层（只有 @property 的回退值）。
	const layers = await page.evaluate(() => {
		const names = new Set<string>();
		const visit = (rules: CSSRuleList, prefix: string) => {
			for (const rule of rules) {
				if (rule instanceof CSSLayerStatementRule) {
					for (const n of rule.nameList) names.add(prefix + n);
				} else if (rule instanceof CSSLayerBlockRule) {
					names.add(prefix + rule.name);
					visit(rule.cssRules, `${prefix}${rule.name}.`);
				} else if (rule instanceof CSSImportRule && rule.layerName !== null) {
					names.add(prefix + rule.layerName);
				}
			}
		};
		for (const sheet of document.styleSheets) visit(sheet.cssRules, "");
		return [...names].filter((n) => !n.includes(".")).sort();
	});
	expect(layers).toEqual(["base", "components", "properties", "theme", "utilities", "vendor"]);

	// 字体随前端打包（#1396）：Geist / Geist Mono / Noto Sans SC 由 @fontsource 复制进 dist，和页面同源加载，不请求外部资源。
	expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(
		/^"?Geist"?/,
	);
	expect(await page.evaluate(() => getComputedStyle(document.body).fontVariantNumeric)).toBe(
		"tabular-nums",
	);

	// 等三套字体都真正解码出来（document.fonts.ready 只保证加载结束；status=loaded 才算可用），再核对每一套都有从本站加载的字重。
	const loaded = await page.evaluate(async () => {
		for (const spec of [
			"400 12px Geist",
			"500 16px Geist",
			"600 24px Geist",
			"400 12px 'Geist Mono'",
			"500 12px 'Geist Mono'",
			"600 12px 'Geist Mono'",
			"400 12px 'Noto Sans SC'",
			"500 12px 'Noto Sans SC'",
			"700 12px 'Noto Sans SC'",
		]) {
			await document.fonts.load(spec, "测试 Abc 123");
		}
		await document.fonts.ready;
		const faces = [...document.fonts].filter((face) => face.status === "loaded");
		const byFamily = (family: string, weight: string) =>
			faces.some(
				(face) => face.family.replace(/^["']|["']$/g, "") === family && face.weight === weight,
			);
		return {
			geist: ["400", "500", "600"].filter((w) => !byFamily("Geist", w)),
			geistMono: ["400", "500", "600"].filter((w) => !byFamily("Geist Mono", w)),
			notoSansSc: ["400", "500", "700"].filter((w) => !byFamily("Noto Sans SC", w)),
		};
	});
	expect(loaded).toEqual({ geist: [], geistMono: [], notoSansSc: [] });
	expect(external).toEqual([]);
});
