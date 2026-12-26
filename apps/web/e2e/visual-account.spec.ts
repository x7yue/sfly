// 视觉回归：账号与登录（登录页、账号菜单、改密码、令牌页）。基线在 e2e/__screenshots__/visual-account.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import type { Page } from "@playwright/test";
import { type E2eFixtures, expect, test } from "./fixtures";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test.describe("账号与登录", () => {
	const ADMIN = { loginName: "root", password: "admin-password-1", displayName: "管理员" };
	// 从没有登录开始：登录页、初始化页本身不跳转；要登录的截图先在登录页登录。
	test.use({ loginAs: null });

	const signIn = async (page: Page) => {
		await page.goto("/login");
		await page.getByLabel("登录名").fill(ADMIN.loginName);
		await page.getByLabel("密码").fill(ADMIN.password);
		await page.getByRole("button", { name: "登录" }).click();
		await expect(
			page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name: /管理员/ }),
		).toBeVisible();
	};

	test.describe("已经有用户", () => {
		test.use({
			controlPlaneOptions: {
				publicHttpUrl: "http://sfly.example:8080",
				version: "0.1.0",
				minAgentVersion: "0.0.0",
				initialAdmin: ADMIN,
			},
		});
		test("登录页", async ({ page }) => {
			await page.goto("/login");
			await expect(page.getByRole("heading", { name: "登录" })).toBeVisible();
			await expect(page).toHaveScreenshot("login.png");
		});

		test("登录页：登录名或密码不对", async ({ page }) => {
			await page.goto("/login");
			await page.getByLabel("登录名").fill(ADMIN.loginName);
			await page.getByLabel("密码").fill("不对的密码");
			await page.getByRole("button", { name: "登录" }).click();
			await expect(page.getByRole("alert")).toContainText("登录名或密码不对");
			await expect(page).toHaveScreenshot("login-error.png");
		});

		test("账号菜单", async ({ page }) => {
			await signIn(page);
			await page
				.getByRole("complementary", { name: "侧边栏" })
				.getByRole("button", { name: /管理员/ })
				.click();
			await expect(page.getByRole("menu")).toBeVisible();
			await expect(page).toHaveScreenshot("account-menu.png");
		});

		test("修改密码弹窗", async ({ page }) => {
			await signIn(page);
			await page
				.getByRole("complementary", { name: "侧边栏" })
				.getByRole("button", { name: /管理员/ })
				.click();
			await page.getByRole("menuitem", { name: "修改密码…" }).click();
			const dialog = page.getByRole("dialog", { name: "修改密码" });
			await dialog.getByRole("button", { name: "修改密码" }).click();
			await expect(dialog.getByLabel("旧密码")).toHaveAccessibleDescription("填写旧密码");
			await expect(page).toHaveScreenshot("account-change-password.png");
		});

		/**
		 * 令牌页的数据：一个已过期（1 天有效期，控制面时钟走过 2 天多）、一个用过的、一个限定项目只要部分范围的、一个已吊销的。
		 * 签发走页面里的同源请求（登录 Cookie 带着浏览器自己的来源信息），时间都是手动时钟给的，每次一样。
		 */
		/** 令牌的前缀里有随机字符（前缀加原值开头的几位），每次不一样：基线里打码。 */
		const tokenPrefixes = (page: Page) => page.locator('[data-slot="token-prefix"]');

		const seedTokens = async (page: Page, clock: E2eFixtures["clock"]) => {
			const issue = (body: object) =>
				page.evaluate(async (payload) => {
					const response = await fetch("/api/account/tokens", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(payload),
					});
					return (await response.json()) as { id: string; token: string };
				}, body);
			await issue({ name: "试用", expires_in_days: 1 });
			// 登录的空闲期限是 12 小时：分几步走，每步之后用一次登录（续期），走过 2 天。
			for (let hours = 0; hours < 50; hours += 10) {
				clock.advance(10 * 3600 * 1000);
				await page.evaluate(() => fetch("/api/auth/me"));
			}
			// 每个令牌隔一分钟签发：列表按创建时间倒排，同一时刻的几个靠随机的 ID 排先后，基线就不稳定了。
			const laptop = await issue({ name: "laptop", expires_in_days: 90 });
			clock.advance(60_000);
			await issue({
				name: "ci-bot",
				scopes: ["read", "run"],
				project: "default",
				expires_in_days: 30,
			});
			clock.advance(60_000);
			const old = await issue({ name: "old-script" });
			// 用一下 laptop：「最后使用」有了时间。
			await page.request.get("/api/account/tokens", {
				headers: { authorization: `Bearer ${laptop.token}` },
			});
			await page.evaluate(async (id) => {
				await fetch(`/api/account/tokens/${id}`, { method: "DELETE" });
			}, old.id);
		};

		test("令牌页：个人令牌的各种状态（有效、已过期、已吊销，最后使用）", async ({
			page,
			clock,
		}) => {
			await signIn(page);
			await seedTokens(page, clock);
			await page.goto("/account/tokens");
			await expect(page.locator('[data-token="laptop"]')).toBeVisible();
			// 已吊销、已过期的收在下面（#1077）：点开之后一起拍。
			await page.getByRole("button", { name: "已吊销或过期的 2 个" }).click();
			await expect(page.locator('[data-token="试用"]')).toContainText("已过期");
			await expect(page.locator('[data-token="old-script"]')).toContainText("已吊销");
			await expect(page).toHaveScreenshot("tokens.png", { mask: [tokenPrefixes(page)] });
		});

		test("令牌页：1280 宽（用过的令牌、过期时间、全部范围：时间折成两行，表格不超出面板）", async ({
			page,
			clock,
		}) => {
			await page.setViewportSize({ width: 1280, height: 800 });
			await signIn(page);
			await seedTokens(page, clock);
			await page.goto("/account/tokens");
			await expect(page.locator('[data-token="laptop"]')).toBeVisible();
			await expect(page.locator('[data-token="laptop"]')).not.toContainText("从未使用");
			await expect(page).toHaveScreenshot("tokens-1280.png", { mask: [tokenPrefixes(page)] });
		});

		test("令牌页：空状态", async ({ page }) => {
			await signIn(page);
			await page.goto("/account/tokens");
			await expect(page.getByText("还没有个人令牌")).toBeVisible();
			await expect(page).toHaveScreenshot("tokens-empty.png");
		});

		test("签发个人令牌弹窗：只选一部分范围，没选范围时「签发」不可用，限定项目从能进的项目里选", async ({
			page,
		}) => {
			await signIn(page);
			await page.goto("/account/tokens");
			await page.getByRole("button", { name: "签发令牌" }).click();
			const dialog = page.getByRole("dialog", { name: "签发个人令牌" });
			await dialog.getByLabel("名称").fill("ci-bot");
			await dialog.getByRole("button", { name: "只选一部分" }).click();
			await dialog.getByLabel("读", { exact: false }).first().uncheck();
			await dialog.getByLabel("限定项目").selectOption("default");
			// 提交一次，标出问题之后「签发」不可用。
			await dialog.getByRole("button", { name: "签发", exact: true }).click();
			await expect(dialog.getByRole("alert")).toContainText("至少选一个范围");
			await expect(dialog.getByRole("button", { name: "签发", exact: true })).toBeDisabled();
			await expect(page).toHaveScreenshot("tokens-issue.png");
		});

		test("令牌签发之后：原值只显示这一次（原值打码，每次不一样）", async ({ page }) => {
			await signIn(page);
			await page.goto("/account/tokens");
			await page.getByRole("button", { name: "签发令牌" }).click();
			const dialog = page.getByRole("dialog", { name: "签发个人令牌" });
			await dialog.getByLabel("名称").fill("laptop");
			await dialog.getByRole("button", { name: "签发" }).click();
			const issued = page.getByRole("dialog", { name: "令牌「laptop」已签发" });
			await expect(issued.getByLabel("令牌原值")).toHaveValue(/^sfly_pat_/);
			await expect(page).toHaveScreenshot("tokens-issued.png", {
				mask: [issued.getByLabel("令牌原值"), tokenPrefixes(page)],
			});
		});

		test("吊销令牌确认弹窗", async ({ page, clock }) => {
			await signIn(page);
			await seedTokens(page, clock);
			await page.goto("/account/tokens");
			await page.locator('[data-token="laptop"]').getByRole("button", { name: "吊销" }).click();
			const dialog = page.getByRole("dialog", { name: "吊销令牌「laptop」？" });
			await expect(dialog).toBeVisible();
			// 遮罩只盖值：表格里的前缀在弹窗底下的看不见，遮罩画在它原来的位置、会盖到弹窗上的字（表格的列右移之后，盖住了弹窗那一行
			// 开头的「前缀」两个字）：整个在弹窗里面的不遮；跨在弹窗边缘上、露出一截的要遮（行高一变，露出的就是随机的字符，
			// 基线不稳）；弹窗里自己的只遮前缀的值。
			await page.evaluate(() => {
				const box = document.querySelector('[role="dialog"]')?.getBoundingClientRect();
				for (const el of document.querySelectorAll('[data-slot="token-prefix"]')) {
					const r = el.getBoundingClientRect();
					const inside =
						box !== undefined &&
						r.left >= box.left &&
						r.right <= box.right &&
						r.top >= box.top &&
						r.bottom <= box.bottom;
					if (!inside || el.closest('[role="dialog"]')) el.setAttribute("data-mask", "");
				}
			});
			await expect(page).toHaveScreenshot("tokens-revoke.png", {
				mask: [page.locator('[data-slot="token-prefix"][data-mask]')],
			});
		});

		test("项目令牌页", async ({ page, clock }) => {
			await signIn(page);
			const issue = (body: object) =>
				page.evaluate(async (payload) => {
					await fetch("/api/projects/default/tokens", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(payload),
					});
				}, body);
			await issue({ name: "nightly", scopes: ["read", "run"], expires_in_days: 365 });
			// 隔一分钟：列表按创建时间倒排，同一时刻的靠随机的 ID 排先后。
			clock.advance(60_000);
			await issue({ name: "docs-publisher", scopes: ["read", "publish"] });
			await page.goto("/projects/default/tokens");
			await expect(page.locator('[data-token="nightly"]')).toBeVisible();
			await expect(page).toHaveScreenshot("tokens-project.png", { mask: [tokenPrefixes(page)] });
		});
	});

	test.describe("公开地址对不上", () => {
		test.use({
			controlPlaneOptions: {
				publicHttpUrl: "http://sfly.example:8080",
				version: "0.1.0",
				minAgentVersion: "0.0.0",
				initialAdmin: ADMIN,
			},
		});

		test("登录页：提示请用公开地址打开", async ({ page }) => {
			// 提示针对内网 http 加 IP 访问（不是安全上下文）；e2e 的 127.0.0.1 是安全上下文，用初始化脚本模拟。
			await page.addInitScript(() => {
				Object.defineProperty(window, "isSecureContext", { value: false });
			});
			await page.goto("/login");
			await expect(page.locator('[data-slot="origin-notice"]')).toContainText(
				"请用 http://sfly.example:8080 打开",
			);
			await expect(page).toHaveScreenshot("login-origin-notice.png");
		});
	});

	test.describe("还没有任何用户", () => {
		test("初始化页：提交时每个必填字段写明原因", async ({ page }) => {
			await page.goto("/setup");
			await expect(page.getByRole("heading", { name: "创建第一个管理员" })).toBeVisible();
			await page.getByRole("button", { name: "创建并登录" }).click();
			await expect(page.getByLabel("初始化码")).toHaveAccessibleDescription("填写初始化码");
			await expect(page).toHaveScreenshot("setup.png");
		});
	});
});
