import type { Locator, Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 令牌页（ADR 0029「凭据」，#491）：账号菜单里的「个人令牌」页和项目的「项目令牌」页：
// 签发（原值只显示一次）、列表（名称、前缀、范围、状态、最后使用）、吊销。令牌真的能用、吊销后真的失效，
// 用真实控制面验证（不是只看页面）。

const ADMIN = { loginName: "root", password: "admin-password-1", displayName: "管理员" };

test.use({ loginAs: null, controlPlaneOptions: { initialAdmin: ADMIN } });

async function signIn(page: Page) {
	await page.goto("/login");
	await page.getByLabel("登录名").fill(ADMIN.loginName);
	await page.getByLabel("密码").fill(ADMIN.password);
	await page.getByRole("button", { name: "登录" }).click();
	await expect(
		page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name: /管理员/ }),
	).toBeVisible();
}

const dialogOf = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });
const row = (page: Page, name: string) => page.locator(`[data-token="${name}"]`);
/** 已吊销、已过期的令牌收在表格下面（#1077）：点开「已吊销或过期的 N 个」。 */
const showPast = (page: Page) =>
	page.getByRole("button", { name: /^已吊销或过期的 \d+ 个$/ }).click();

/** 在签发弹窗里读出令牌的原值（只显示这一次）。 */
async function issuedToken(dialog: Locator): Promise<string> {
	return dialog.getByLabel("令牌原值").inputValue();
}

test.describe("个人令牌页", () => {
	test("账号菜单进入；签发时原值只显示一次（关掉之后页面和刷新里都没有）；令牌能用；吊销后立即失效", async ({
		page,
		request,
	}) => {
		await signIn(page);
		await page
			.getByRole("complementary", { name: "侧边栏" })
			.getByRole("button", { name: /管理员/ })
			.click();
		await page.getByRole("menuitem", { name: "个人令牌" }).click();
		await expect(page).toHaveURL(/\/account\/tokens$/);
		await expect(page.getByRole("heading", { name: "个人令牌", exact: true })).toBeVisible();
		await expect(page.getByText("还没有个人令牌")).toBeVisible();

		await page.getByRole("button", { name: "签发令牌" }).click();
		const dialog = dialogOf(page, "签发个人令牌");
		// 第一次提交之前不报错；提交时校验名称，焦点放到名称上。
		await dialog.getByRole("button", { name: "签发" }).click();
		await expect(dialog.getByLabel("名称")).toBeFocused();
		await expect(dialog.getByLabel("名称")).toHaveAccessibleDescription(/填写令牌的名称/);

		await dialog.getByLabel("名称").fill("ci-bot");
		// 默认是全部范围（「范围的选法」停在「全部范围」，下面没有勾选项），有效期默认 90 天。
		const scopeChoice = dialog.getByRole("group", { name: "范围的选法" });
		await expect(scopeChoice.getByRole("button", { name: "全部范围" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect(dialog.getByRole("checkbox")).toHaveCount(0);
		await expect(dialog.getByLabel("有效期")).toHaveValue("90");
		await scopeChoice.getByRole("button", { name: "只选一部分" }).click();
		await expect(dialog.getByRole("checkbox", { name: /^读/ })).toBeChecked();
		await dialog.getByLabel("运行", { exact: false }).first().check();
		await dialog.getByRole("button", { name: "签发" }).click();

		const issued = dialogOf(page, "令牌「ci-bot」已签发");
		await expect(issued).toBeVisible();
		const token = await issuedToken(issued);
		expect(token).toMatch(/^sfly_pat_[A-Za-z0-9_-]{16,}$/);
		// 显示原值的时候 Esc、点遮罩都不关，也没有右上角的关闭按钮：只能点「我已保存，完成」。
		await page.keyboard.press("Escape");
		await expect(issued).toBeVisible();
		await page.mouse.click(5, 5);
		await expect(issued).toBeVisible();
		await expect(issued.getByRole("button", { name: "关闭" })).toHaveCount(0);
		await issued.getByRole("button", { name: "我已保存，完成" }).click();
		await expect(issued).toBeHidden();
		// 点「完成」关掉之后焦点回到「签发令牌」（签发前列表是空的，按钮在空状态里；签发之后在页头，同一时刻只有一个）。
		await expect(page.getByRole("button", { name: "签发令牌" })).toBeFocused();

		// 列表里只有前缀，没有原值：页面的 HTML 里找不到它，刷新之后也找不到。
		const tokenRow = row(page, "ci-bot");
		await expect(tokenRow).toContainText(token.slice(0, 12));
		await expect(tokenRow).toContainText("读、运行");
		await expect(tokenRow).toContainText("不限定");
		await expect(tokenRow).toContainText("从未使用");
		await expect(tokenRow).toContainText("有效");
		expect(await page.content()).not.toContain(token);
		await page.reload();
		await expect(row(page, "ci-bot")).toBeVisible();
		expect(await page.content()).not.toContain(token);

		// 令牌真的能用：请求头里带它，控制面认出是这个令牌（列表里标出「当前」）。
		const used = await request.get("/api/account/tokens", {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(used.status()).toBe(200);
		const body = (await used.json()) as { tokens: { name: string; current: boolean }[] };
		expect(body.tokens).toEqual([expect.objectContaining({ name: "ci-bot", current: true })]);
		// 用过之后「最后使用」有了时间（精确到分钟）。
		await page.reload();
		await expect(row(page, "ci-bot")).not.toContainText("从未使用");

		// 吊销：确认弹窗说明后果；成功后这一行挪到收起的「已吊销或过期」里（#1077），状态是「已吊销」，没有吊销按钮；令牌立即 401。
		await row(page, "ci-bot").getByRole("button", { name: "吊销" }).click();
		const revoke = dialogOf(page, "吊销令牌「ci-bot」？");
		await expect(revoke).toContainText("立即失效");
		await revoke.getByRole("button", { name: "吊销" }).click();
		await expect(page.getByText("已吊销令牌「ci-bot」")).toBeVisible();
		await expect(row(page, "ci-bot")).toHaveCount(0);
		await showPast(page);
		await expect(row(page, "ci-bot")).toContainText("已吊销");
		await expect(row(page, "ci-bot").getByRole("button", { name: "吊销" })).toBeHidden();
		const after = await request.get("/api/account/tokens", {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(after.status()).toBe(401);
	});

	test("刚签发的令牌：原值比只读框宽，也能整个选中、用键盘和「复制」按钮复制出完整的原值", async ({
		page,
	}) => {
		await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
		await signIn(page);
		await page.goto("/account/tokens");
		await page.getByRole("button", { name: "签发令牌" }).click();
		const dialog = dialogOf(page, "签发个人令牌");
		await dialog.getByLabel("名称").fill("copy-check");
		await dialog.getByRole("button", { name: "签发", exact: true }).click();
		const issued = dialogOf(page, "令牌「copy-check」已签发");
		const box = issued.getByLabel("令牌原值");
		const token = await issuedToken(issued);
		// 基线里原值是遮住的，这里量：原值比只读框宽（框里放不下，只显示一部分）。
		// 实际加载的等宽字（Geist Mono 字体包随 #1396 引入，之前回退到中文字体）下 57 个字符在 520px 弹窗里放得下，
		// 把视口收窄到 480：弹窗按 max-w calc(100vw-40px) 收窄，只读框跟着变窄，原值就比框宽了（任何字体下都成立）。
		await page.setViewportSize({ width: 480, height: 800 });
		const sizes = await box.evaluate((el: HTMLInputElement) => ({
			scroll: el.scrollWidth,
			client: el.clientWidth,
		}));
		expect(sizes.scroll, "原值比只读框宽").toBeGreaterThan(sizes.client);
		// 弹出来时焦点就在框里、原值整个被选中：选区从头到尾。
		await expect(box).toBeFocused();
		const selection = await box.evaluate((el: HTMLInputElement) => [
			el.selectionStart,
			el.selectionEnd,
			el.value.length,
		]);
		expect(selection).toEqual([0, token.length, token.length]);
		// 键盘复制拿到完整的原值。
		await page.keyboard.press("ControlOrMeta+c");
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
		// 「复制」按钮拿到的也是完整的原值。
		await page.evaluate(() => navigator.clipboard.writeText(""));
		await issued.getByRole("button", { name: "复制" }).click();
		await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(token);
		await issued.getByRole("button", { name: "我已保存，完成" }).click();
	});

	test("签发的校验：没选范围、同名的有效令牌已经有了，都写明原因；限定项目从能进的项目里选", async ({
		page,
	}) => {
		await signIn(page);
		await page.goto("/account/tokens");
		await page.getByRole("button", { name: "签发令牌" }).click();
		const dialog = dialogOf(page, "签发个人令牌");

		const issue = dialog.getByRole("button", { name: "签发", exact: true });
		await dialog.getByLabel("名称").fill("laptop");
		await dialog.getByRole("button", { name: "只选一部分" }).click();
		// 默认勾着「读」：取消之后一个范围都没有。
		await dialog.getByLabel("读", { exact: false }).first().uncheck();
		await issue.click();
		await expect(dialog.getByRole("alert")).toContainText("至少选一个范围");
		// 标着问题的时候「签发」不可用（看起来不该能点），改好之后恢复；焦点在第一个勾选框上，不落到页面上。
		await expect(issue).toBeDisabled();
		await expect(dialog.getByRole("checkbox").first()).toBeFocused();

		await dialog.getByLabel("读", { exact: false }).first().check();
		await expect(issue).toBeEnabled();

		// 限定项目是下拉，候选是我能进的项目（写不出不存在的标识）：限定到默认项目，列表里「限定项目」显示它。
		// 平台管理员能进每个项目，默认项目和公共项目都在。
		await expect(dialog.getByLabel("限定项目").getByRole("option")).toContainText([
			"不限定",
			"默认项目（default）",
			"公共项目（public）",
		]);
		await dialog.getByLabel("限定项目").selectOption("default");
		await dialog.getByLabel("有效期").selectOption("never");
		await issue.click();
		await dialogOf(page, "令牌「laptop」已签发")
			.getByRole("button", { name: "我已保存，完成" })
			.click();
		await expect(row(page, "laptop")).toContainText("default");
		await expect(row(page, "laptop")).toContainText("不过期");

		// 同名的有效令牌已经有了：错误写在弹窗里，不发通知。
		await page.getByRole("button", { name: "签发令牌" }).click();
		const again = dialogOf(page, "签发个人令牌");
		await again.getByLabel("名称").fill("laptop");
		await again.getByRole("button", { name: "签发" }).click();
		await expect(again.getByRole("alert")).toContainText("已经有一个同名的有效令牌");
		// 吊销旧的之后同名的就能签了。
		await again.getByRole("button", { name: "取消" }).click();
		await row(page, "laptop").getByRole("button", { name: "吊销" }).click();
		await dialogOf(page, "吊销令牌「laptop」？").getByRole("button", { name: "吊销" }).click();
		await expect(row(page, "laptop")).toHaveCount(0);
		await page.getByRole("button", { name: "签发令牌" }).click();
		await dialogOf(page, "签发个人令牌").getByLabel("名称").fill("laptop");
		await dialogOf(page, "签发个人令牌").getByRole("button", { name: "签发" }).click();
		await expect(dialogOf(page, "令牌「laptop」已签发")).toBeVisible();
	});

	// 控制面的时钟要走过 31 天，默认的登录闲置时限（12 小时）会先到，页面按「登录失效」回到登录页（#490），
	// 看不到令牌列表了：这一条把登录闲置时限放长，只留令牌自己的有效期。
	test.describe("时钟走过令牌的有效期", () => {
		test.use({
			controlPlaneOptions: { initialAdmin: ADMIN, loginIdleMs: 365 * 24 * 3600 * 1000 },
		});

		test("过期的令牌：到了过期时间，列表里变成「已过期」，不再有吊销按钮，令牌 401", async ({
			page,
			request,
			clock,
		}) => {
			await signIn(page);
			await page.goto("/account/tokens");
			await page.getByRole("button", { name: "签发令牌" }).click();
			const dialog = dialogOf(page, "签发个人令牌");
			await dialog.getByLabel("名称").fill("short-lived");
			await dialog.getByLabel("有效期").selectOption("30");
			await dialog.getByRole("button", { name: "签发" }).click();
			const issued = dialogOf(page, "令牌「short-lived」已签发");
			const token = await issuedToken(issued);
			await issued.getByRole("button", { name: "我已保存，完成" }).click();
			await expect(row(page, "short-lived")).toContainText("有效");

			// 控制面的时钟走到 31 天之后：页面按控制面的时间算，到点就是「已过期」，挪到收起的那一组里（#1077）。
			clock.advance(31 * 24 * 3600 * 1000);
			await expect(row(page, "short-lived")).toHaveCount(0, { timeout: 15_000 });
			await showPast(page);
			await expect(row(page, "short-lived")).toContainText("已过期");
			await expect(row(page, "short-lived").getByRole("button", { name: "吊销" })).toBeHidden();
			const expired = await request.get("/api/account/tokens", {
				headers: { authorization: `Bearer ${token}` },
			});
			expect(expired.status()).toBe(401);
		});
	});
});

test.describe("项目令牌页", () => {
	test("「只选一部分」一个都不勾：在「签发」上按 Enter，焦点到第一个勾选框（不落到页面上），用键盘勾上之后「签发」恢复", async ({
		page,
	}) => {
		await signIn(page);
		await page.goto("/account/tokens");
		await page.getByRole("button", { name: "签发令牌" }).click();
		const dialog = dialogOf(page, "签发个人令牌");
		const issue = dialog.getByRole("button", { name: "签发", exact: true });
		await dialog.getByLabel("名称").fill("keyboard-user");
		await dialog.getByRole("button", { name: "只选一部分" }).click();
		await dialog.getByLabel("读", { exact: false }).first().uncheck();
		// 键盘：焦点在「签发」上按 Enter。提交之后「签发」不可用，焦点不能留在它上面。
		await issue.focus();
		await page.keyboard.press("Enter");
		await expect(dialog.getByRole("alert")).toContainText("至少选一个范围");
		await expect(issue).toBeDisabled();
		const first = dialog.getByRole("checkbox").first();
		await expect(first).toBeFocused();
		// 空格勾上它：「签发」恢复，焦点还在勾选框上。
		await page.keyboard.press("Space");
		await expect(first).toBeChecked();
		await expect(issue).toBeEnabled();
		await expect(first).toBeFocused();
	});

	test("Esc 关掉签发弹窗之后，焦点回到打开它的「签发令牌」按钮", async ({ page }) => {
		await signIn(page);
		await page.goto("/account/tokens");
		await page.getByRole("button", { name: "签发令牌" }).click();
		await expect(dialogOf(page, "签发个人令牌")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(dialogOf(page, "签发个人令牌")).toBeHidden();
		await expect(page.getByRole("button", { name: "签发令牌" })).toBeFocused();
	});

	// Iris 玻璃壳层下 1280 宽的侧栏仍是 248（≥1180 不自动收起），内容区只有 932，项目令牌表会横向溢出 19px；
	// 按 SPEC 基准视口 1440×900（内容宽 1092）量这条版面断言。
	test("1440×900：令牌用过、有过期时间、勾上除「管理」之外的四个范围、名称很长，这几样同时成立时：表格不超出面板、「吊销」看得见，名称列不窄于 11rem，范围折成一行、只在顿号处换行，三个时间不拆开日期", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await signIn(page);
		const longName = "夜间批量回归和发布前检查用的自动化脚本-第二套环境";
		const issued = await page.evaluate(async (name) => {
			const response = await fetch("/api/account/tokens", {
				method: "POST",
				headers: { "content-type": "application/json" },
				// 五个范围全有时只写「全部范围」（#1077）：列出来最长的是四个。
				body: JSON.stringify({
					name,
					project: "default",
					expires_in_days: 90,
					scopes: ["read", "run", "edit", "publish"],
				}),
			});
			return (await response.json()) as { token: string };
		}, longName);
		// 用过：用它自己请求一次接口，「最后使用」成了一个时间（没用过时只是「从未使用」，列窄得多）。
		const used = await page.request.get("/api/account/tokens", {
			headers: { authorization: `Bearer ${issued.token}` },
		});
		expect(used.ok()).toBe(true);
		await page.goto("/account/tokens");
		const tokenRow = row(page, longName);
		await expect(tokenRow).toBeVisible();
		await expect(tokenRow).toContainText("读、运行、编辑、发布");
		await expect(tokenRow).not.toContainText("从未使用");
		const measured = await page.evaluate((name) => {
			const table = document.querySelector("table") as HTMLElement;
			const head = [...table.querySelectorAll("th")].find((th) => th.textContent === "名称");
			const scopes = document.querySelector(`[data-token="${name}"] td:nth-child(3) span`);
			const fence = table.parentElement as HTMLElement;
			// 范围按顿号分成一段一段（每段是连着顿号的一个范围）：按排出来的行数把每一行的字拼出来。
			const lines: string[] = [];
			let top = Number.NaN;
			for (const unit of [...(scopes as HTMLElement).children] as HTMLElement[]) {
				const at = Math.round(unit.getBoundingClientRect().top);
				if (at !== top) {
					lines.push("");
					top = at;
				}
				lines[lines.length - 1] += unit.textContent ?? "";
			}
			// 「吊销」按钮：右边缘在面板里面（不被推到面板外面看不到）；三个时间格：按文字排出来的行（每个字符的矩形分行）数，
			// 不按格子的高度猜：每格最多两行，第一行是完整的日期，第二行（有的话）是时间，不能在日期里面断开。
			const revoke = document.querySelector(`[data-token="${name}"] button`) as HTMLElement;
			const rowCells = [...document.querySelectorAll(`[data-token="${name}"] td`)] as HTMLElement[];
			const dateCells = rowCells.filter((td) =>
				/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(td.textContent ?? ""),
			);
			const linesOf = (cell: HTMLElement) => {
				const out: string[] = [];
				let top = Number.NaN;
				const range = document.createRange();
				const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					const text = node.textContent ?? "";
					for (let i = 0; i < text.length; i++) {
						range.setStart(node, i);
						range.setEnd(node, i + 1);
						const rect = range.getClientRects()[0];
						// 断行处的空格没有宽度：不算在哪一行里。
						if (!rect || rect.width === 0) continue;
						const at = Math.round(rect.top);
						if (at !== top) {
							out.push("");
							top = at;
						}
						out[out.length - 1] = `${out[out.length - 1]}${text[i]}`;
					}
				}
				return out.map((line) => line.trim());
			};
			const dates = dateCells.map((td) => ({
				lines: linesOf(td),
				width: Math.round(td.getBoundingClientRect().width * 10) / 10,
				height: Math.round(td.getBoundingClientRect().height),
			}));
			return {
				lines,
				revokeRight: Math.round(revoke.getBoundingClientRect().right),
				fenceRight: Math.round(fence.getBoundingClientRect().right),
				dates,
				name: Math.round((head as HTMLElement).getBoundingClientRect().width),
				scopeLines: Math.round(
					(scopes as HTMLElement).getBoundingClientRect().height /
						Number.parseFloat(getComputedStyle(scopes as HTMLElement).lineHeight),
				),
				overflow: Math.round(table.getBoundingClientRect().width - fence.clientWidth),
			};
		}, longName);
		console.log(`令牌页 1440×900：${JSON.stringify(measured)}`);
		// 名称列不窄于 11rem（176px，已含内边距）；表格没有比面板宽（1440 宽下其他列加起来要给名称留够这 176px）；
		// 四个范围排成一行（7.5rem 的上限之内），换行只在顿号处（不在词中间断开）。
		expect(measured.name, JSON.stringify(measured)).toBeGreaterThanOrEqual(176);
		expect(measured.overflow, JSON.stringify(measured)).toBeLessThanOrEqual(0);
		expect(measured.scopeLines, JSON.stringify(measured)).toBe(1);
		expect(measured.lines, JSON.stringify(measured)).toEqual(["读、运行、编辑、发布"]);
		// 创建、最后使用、过期三个时间都有：每格最多两行——1440×900（内容宽 1092）下日期和时间排得进一行；放不下时第一行是完整的日期、
		// 第二行是时间（只在日期和时间之间的空格处折行，不在日期里面断开：浏览器在连字符后面也能断行，那样一格会折成
		// 「2026-」「01-03」「10:02」三行）。
		expect(measured.dates, JSON.stringify(measured)).toHaveLength(3);
		for (const { lines } of measured.dates) {
			expect([1, 2], JSON.stringify(measured)).toContain(lines.length);
			if (lines.length === 1) {
				expect(lines[0] ?? "", JSON.stringify(measured)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
			} else {
				expect(lines[0] ?? "", JSON.stringify(measured)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
				expect(lines[1] ?? "", JSON.stringify(measured)).toMatch(/^\d{2}:\d{2}$/);
			}
		}
		expect(measured.revokeRight, JSON.stringify(measured)).toBeLessThanOrEqual(measured.fenceRight);
		await expect(tokenRow.getByRole("button", { name: "吊销" })).toBeInViewport({ ratio: 1 });
	});

	test("按路径里的项目显示：签发的范围里没有「管理」；列表、吊销；个人令牌页指向它", async ({
		page,
		request,
	}) => {
		await signIn(page);
		await page.goto("/account/tokens");
		// 侧栏底部的管理区也有一个「项目令牌」（#1411 方案 A）：这里点的是个人令牌页说明里的行内链接。
		await page.getByRole("main").getByRole("link", { name: "项目令牌" }).click();
		await expect(page).toHaveURL(/\/p\/default\/tokens$/);
		await expect(page.getByRole("heading", { name: "项目令牌", exact: true })).toBeVisible();
		await expect(page.getByText("这个项目还没有项目令牌")).toBeVisible();
		// 项目令牌页能回到个人令牌页。
		await expect(page.getByRole("link", { name: "个人令牌", exact: true })).toBeVisible();

		await page.getByRole("button", { name: "签发令牌" }).click();
		const dialog = dialogOf(page, "签发项目令牌");
		// 项目令牌的范围必选，不能带「管理」：选项里没有它，并写明原因。
		await expect(dialog.getByLabel("管理", { exact: false })).toHaveCount(0);
		await expect(dialog).toContainText("项目令牌不能带「管理」范围");
		await expect(dialog.getByLabel("限定项目")).toHaveCount(0);

		await dialog.getByLabel("名称").fill("nightly");
		await dialog.getByLabel("读", { exact: false }).first().uncheck();
		await dialog.getByRole("button", { name: "签发", exact: true }).click();
		await expect(dialog.getByRole("alert")).toContainText("至少选一个范围");
		await expect(dialog.getByRole("button", { name: "签发", exact: true })).toBeDisabled();
		await dialog.getByLabel("读", { exact: false }).first().check();
		await dialog.getByLabel("运行", { exact: false }).first().check();
		await dialog.getByRole("button", { name: "签发" }).click();

		const issued = dialogOf(page, "令牌「nightly」已签发");
		const token = await issuedToken(issued);
		expect(token).toMatch(/^sfly_prj_[A-Za-z0-9_-]{16,}$/);
		await issued.getByRole("button", { name: "我已保存，完成" }).click();
		// 弹窗关掉（退出动画结束、DOM 里没有了）之后，页面里才不该再有原值。
		await expect(issued).toBeHidden();
		await expect(row(page, "nightly")).toContainText("读、运行");
		await expect(row(page, "nightly")).toContainText("有效");
		// 项目令牌属于项目、不随签发人失效，但记着是谁签发的：「签发人」列写着登录的这个人。
		await expect(row(page, "nightly").locator('[data-slot="token-issuer"]')).toHaveText("管理员");
		expect(await page.content()).not.toContain(token);

		// 项目令牌属于项目，不是某个人：个人令牌页里没有它。
		await page.goto("/account/tokens");
		await expect(page.getByText("还没有个人令牌")).toBeVisible();

		await page.goto("/projects/default/tokens");
		await row(page, "nightly").getByRole("button", { name: "吊销" }).click();
		await dialogOf(page, "吊销令牌「nightly」？").getByRole("button", { name: "吊销" }).click();
		await expect(row(page, "nightly")).toHaveCount(0);
		await showPast(page);
		await expect(row(page, "nightly")).toContainText("已吊销");
		const gone = await request.get("/api/projects/default/tokens", {
			headers: { authorization: `Bearer ${token}` },
		});
		// 吊销了就是 401；（没吊销时项目令牌也没有「管理」范围，读不了令牌列表：403）。
		expect(gone.status()).toBe(401);
	});

	test("没有「管理」范围（或项目不存在）时：照实显示控制面的说明，不装作没有令牌", async ({
		page,
	}) => {
		await signIn(page);
		await page.route("**/api/projects/default/tokens", (route) =>
			route.fulfill({
				status: 403,
				contentType: "application/json",
				body: JSON.stringify({
					error: {
						code: "forbidden",
						message: "这个操作需要「管理」范围，你在这个项目里没有",
					},
				}),
			}),
		);
		await page.goto("/projects/default/tokens");
		await expect(page.getByText("无法加载令牌")).toBeVisible();
		await expect(page.getByText("这个操作需要「管理」范围")).toBeVisible();
		await expect(page.getByText("这个项目还没有项目令牌")).toBeHidden();
	});
});

test("列表默认只列有效的；已吊销、已过期的收在下面，页头数有效的；全部范围签发的写「全部范围」（#1077）", async ({
	page,
}) => {
	await signIn(page);
	// 用登录 Cookie 签发、吊销（和页面同一个会话）：两个有效的（全部范围、只有「读」），两个吊销了的。
	const headers = { "sec-fetch-site": "same-origin" };
	const issue = async (name: string, scopes?: string[]) => {
		const response = await page.request.post("/api/account/tokens", {
			headers,
			data: { name, ...(scopes && { scopes }) },
		});
		expect(response.ok()).toBe(true);
		return ((await response.json()) as { id: string }).id;
	};
	await issue("everything");
	await issue("read-only", ["read"]);
	for (const name of ["old-1", "old-2"]) {
		const id = await issue(name);
		expect((await page.request.delete(`/api/account/tokens/${id}`, { headers })).ok()).toBe(true);
	}

	await page.goto("/account/tokens");
	const live = page.getByRole("table", { name: "个人令牌列表" });
	await expect(live.locator("[data-token]")).toHaveCount(2);
	await expect(row(page, "old-1")).toHaveCount(0);
	await expect(page.getByRole("main")).toContainText(/令牌\s*2/);
	const toggle = page.getByRole("button", { name: "已吊销或过期的 2 个" });
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await toggle.click();
	const past = page.getByRole("table", { name: "已吊销或过期的令牌" });
	await expect(past.locator("[data-token]")).toHaveCount(2);
	for (const name of ["old-1", "old-2"]) await expect(row(page, name)).toContainText("已吊销");
	await page.getByRole("button", { name: "收起已吊销或过期的令牌" }).click();
	await expect(past).toHaveCount(0);

	// 范围一列：全部五个写「全部范围」，展开的范围和说明给读屏（悬停是同一句）；只选一部分的照旧列出。
	const everything = row(page, "everything").getByRole("cell").nth(2);
	await expect(everything).toHaveText(
		"全部范围（读、运行、编辑、发布、管理；使用时和你当时的角色取交集）",
	);
	await expect(row(page, "read-only").getByRole("cell").nth(2)).toHaveText("读");
});

test("项目令牌带齐能签的四个范围（除「管理」）：范围一列写「全部范围」，和个人令牌同一个写法（#1077）", async ({
	page,
}) => {
	await signIn(page);
	const headers = { "sec-fetch-site": "same-origin" };
	const issue = async (name: string, scopes: string[]) => {
		const response = await page.request.post("/api/projects/default/tokens", {
			headers,
			data: { name, scopes },
		});
		expect(response.ok()).toBe(true);
	};
	await issue("all-five", ["read", "run", "edit", "publish"]);
	await issue("read-run", ["read", "run"]);
	await page.goto("/p/default/tokens");
	await expect(row(page, "all-five").getByRole("cell").nth(2)).toHaveText(
		"全部范围（读、运行、编辑、发布；项目令牌不能带「管理」）",
	);
	await expect(row(page, "read-run").getByRole("cell").nth(2)).toHaveText("读、运行");
});

test("没有「管理」范围的成员（#1075）：项目令牌页写明要什么权限、去项目设置，不读列表；个人令牌页的说明不链到项目令牌", async ({
	page,
	controlPlane,
}) => {
	await signInAs(page.context(), controlPlane, { login: "bob", role: "editor" });
	const listed: string[] = [];
	page.on("request", (r) => {
		if (new URL(r.url()).pathname === "/api/projects/default/tokens") listed.push(r.url());
	});
	await page.goto("/account/tokens");
	await expect(page.getByText("给自动化用的项目令牌由项目管理员签发。")).toBeVisible();
	await expect(page.getByRole("link", { name: "项目令牌" })).toHaveCount(0);

	await page.goto("/p/default/tokens");
	const notice = page.getByRole("region", {
		name: "查看和管理项目令牌要这个项目的「管理」范围",
	});
	await expect(notice).toBeVisible();
	await expect(page.getByText("无法加载令牌")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "重试" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "签发令牌" })).toHaveCount(0);
	await expect(notice.getByRole("link", { name: "项目设置" })).toHaveAttribute(
		"href",
		"/p/default/settings",
	);
	expect(listed).toEqual([]);
});
