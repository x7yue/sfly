import type { Page } from "@playwright/test";
import type { SecretView } from "@sfly/schema";
import { TestAccounts } from "../../server/test/support/credentials.js";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { PARAM_SCENARIO } from "./run-drawer-scenario";
import { createRunPreset, setProjectSecret } from "./run-presets-support";
import { createScenario, publishPackage } from "./support";

// 项目设置里的「项目密钥」页（#503 的第 1 个 PR）：设置、替换、删除；值只进不出，页面上任何时候都看不到它；
// 账号菜单里的入口只给有「管理」范围的人。

const VALUE = "fake-console-secret-58a1c2";

/** 顶栏右上角的账号菜单：按钮的名字是登录的人的显示名。 */
const accountMenu = (page: Page, name: string) =>
	page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name });

const rows = (page: Page) => page.getByRole("table", { name: "项目密钥列表" }).getByRole("row");

test("设置、替换、删除密钥：列表只有名字和设置的人，值不出现在页面上", async ({ page }) => {
	await page.goto("/projects/default/secrets");
	await expect(page.getByText("还没有项目密钥")).toBeVisible();
	await page.getByRole("button", { name: "设置密钥" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("textbox", { name: "名字" }).fill("db-password");
	const value = dialog.getByLabel("值");
	await expect(value).toHaveAttribute("type", "password");
	await value.fill(VALUE);
	await dialog.getByRole("button", { name: "设置" }).click();
	await expect(dialog).toBeHidden();
	await expect(rows(page)).toHaveCount(2);
	await expect(rows(page).nth(1)).toContainText("db-password");
	await expect(rows(page).nth(1)).toContainText("tester");

	// 替换：名字不能改，值重新填；按 JSON 解析时不是 JSON 的不提交。
	await rows(page).nth(1).getByRole("button", { name: "替换" }).click();
	await expect(dialog.getByRole("heading")).toHaveText("替换密钥「db-password」");
	await expect(dialog.getByRole("textbox", { name: "名字" })).toHaveCount(0);
	await dialog.getByLabel("新的值").fill(`${VALUE}-not-json`);
	await dialog.getByRole("checkbox", { name: /按 JSON 解析/ }).check();
	await dialog.getByRole("button", { name: "替换" }).click();
	await expect(dialog.getByText("不是合法的 JSON")).toBeVisible();
	await dialog.getByLabel("新的值").fill(`{"password":"${VALUE}"}`);
	await dialog.getByRole("button", { name: "替换" }).click();
	await expect(dialog).toBeHidden();

	await expect(page.locator("body")).not.toContainText(VALUE);
	const html = await page.content();
	expect(html).not.toContain(VALUE);

	await rows(page).nth(1).getByRole("button", { name: "删除" }).click();
	await dialog.getByRole("button", { name: "删除" }).click();
	await expect(page.getByText("还没有项目密钥")).toBeVisible();
});

test("名字不合规则：不提交，写明规则", async ({ page }) => {
	await page.goto("/projects/default/secrets");
	await page.getByRole("button", { name: "设置密钥" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("textbox", { name: "名字" }).fill("has space");
	await dialog.getByLabel("值").fill(VALUE);
	await dialog.getByRole("button", { name: "设置" }).click();
	await expect(dialog.getByText("名字是 1 到 64 个字母（任何文字）、数字、_、-、.")).toBeVisible();
	await expect(dialog).toBeVisible();
});

test("升级前存下的名字是 . 的密钥：替换时直接说明这个名字不能再用、请换名字新建，不让填新值，也不发请求（#791）", async ({
	page,
}) => {
	// 接口已经建不出这样的密钥：列表的响应里放一条，模拟升级前存下的。
	const at = "2026-11-01T00:00:00.000Z";
	// 按接口的类型写：响应的形状变了（比如加字段）编译就过不了，不会让页面拿到缺字段的数据而崩掉。
	const legacy: SecretView = {
		name: ".",
		created_at: at,
		updated_at: at,
		updated_by: "旧人",
		used_by: [],
	};
	await page.route("**/api/projects/default/secrets", (route) =>
		route.request().method() === "GET"
			? route.fulfill({
					json: { secrets: [legacy] },
				})
			: route.fallback(),
	);
	const writes: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/secrets") && request.method() !== "GET") {
			writes.push(`${request.method()} ${request.url()}`);
		}
	});
	await page.goto("/projects/default/secrets");
	await rows(page).nth(1).getByRole("button", { name: "替换" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("alert")).toHaveText(
		"这个名字不能是 . 或 ..（放进请求路径会被改写成别的路径），已不允许再设置：请换个名字新建这个密钥。",
	);
	await expect(dialog.getByLabel("新的值")).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: "替换" })).toHaveCount(0);
	await dialog.getByText("关闭", { exact: true }).click();
	await expect(dialog).toBeHidden();
	expect(writes).toEqual([]);
});

test("项目切换菜单里的「项目令牌」「项目密钥」只给有「管理」范围的人，账号菜单里没有它们（#1076）；编辑者直接打开页面看到要什么权限、去项目设置的链接，不读列表（#1075）", async ({
	page,
	controlPlane,
}) => {
	const switcher = () => page.getByRole("button", { name: /切换项目/ });
	await page.goto("/");
	await accountMenu(page, "tester").click();
	await expect(page.getByRole("menuitem", { name: "修改密码…" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "项目密钥" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await switcher().click();
	await expect(page.getByRole("menuitem", { name: "项目令牌" })).toBeVisible();
	await page.getByRole("menuitem", { name: "项目密钥" }).click();
	await expect(page).toHaveURL(/\/p\/default\/secrets$/);

	await signInAs(page.context(), controlPlane, { login: "bob", role: "editor" });
	await page.goto("/");
	await switcher().click();
	await expect(page.getByRole("menuitem", { name: "项目设置" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "项目令牌" })).toHaveCount(0);
	await expect(page.getByRole("menuitem", { name: "项目密钥" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	const listed: string[] = [];
	page.on("request", (r) => {
		if (new URL(r.url()).pathname === "/api/projects/default/secrets") listed.push(r.url());
	});
	await page.goto("/projects/default/secrets");
	const notice = page.getByRole("region", {
		name: "查看和管理项目密钥要这个项目的「管理」范围",
	});
	await expect(notice).toBeVisible();
	await expect(page.getByText("无法加载项目密钥")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "重试" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "设置密钥" })).toHaveCount(0);
	await notice.getByRole("link", { name: "项目设置" }).click();
	await expect(page).toHaveURL(/\/p\/default\/settings$/);
	expect(listed).toEqual([]);
});

test("被预设引用的密钥：列表写出场景、预设、参数，场景名可点；删除对话框只列出引用、不给「删除」，场景名可点（#1078）", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane);
	await setProjectSecret(controlPlane, "prod-token", "fake-ref-token-1a2b3c");
	await setProjectSecret(controlPlane, "spare-secret", "fake-ref-spare-1a2b3c");
	const id = await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await createRunPreset(controlPlane, id, {
		name: "生产环境",
		params: [{ name: "api_token", secret_ref: "prod-token" }],
	});
	await createRunPreset(controlPlane, id, {
		name: "预发环境",
		params: [
			{ name: "api_token", secret_ref: "prod-token" },
			{ name: "host", secret_ref: "prod-token" },
		],
	});
	await page.goto("/projects/default/secrets");

	const used = page.locator('[data-secret="prod-token"]');
	const uses = used.locator("[data-secret-use]");
	await expect(uses).toHaveText([
		"巡检 · 生产环境 · api_token",
		"巡检 · 预发环境 · api_token",
		"巡检 · 预发环境 · host",
	]);
	await expect(page.locator('[data-secret="spare-secret"]')).toContainText("没有引用");
	await expect(uses.first().getByRole("link", { name: "巡检" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${id}`,
	);

	// 还被引用：对话框里列出引用（同一份清单只出现一次），没有「删除」，只能关掉；场景名可点。
	await used.getByRole("button", { name: "删除" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("还被下面这些预设引用，先改掉这些引用再删除");
	await expect(dialog.locator("[data-secret-use]")).toHaveText([
		"巡检 · 生产环境 · api_token",
		"巡检 · 预发环境 · api_token",
		"巡检 · 预发环境 · host",
	]);
	await expect(dialog.getByRole("button", { name: "删除", exact: true })).toHaveCount(0);
	await expect(dialog.getByRole("link", { name: "巡检" }).first()).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${id}`,
	);
	await dialog.getByRole("button", { name: "知道了" }).click();
	await expect(dialog).toBeHidden();

	// 没有引用的：对话框里没有这段提示，可以删。
	await page.locator('[data-secret="spare-secret"]').getByRole("button", { name: "删除" }).click();
	await expect(dialog).not.toContainText("还被下面这些预设引用");
	await dialog.getByRole("button", { name: "删除" }).click();
	await expect(page.locator('[data-secret="spare-secret"]')).toHaveCount(0);
});

test("读到过列表之后被降级成没有「管理」：缓存里的列表还在，页头的「设置密钥」也不显示，换成要什么权限的说明（#1075）", async ({
	page,
	controlPlane,
}) => {
	await setProjectSecret(controlPlane, "prod-token", "fake-cache-token-1a2b3c");
	await signInAs(page.context(), controlPlane, { login: "dana", role: "project_admin" });
	await page.goto("/p/default/secrets");
	await expect(page.locator('[data-secret="prod-token"]')).toBeVisible();
	await expect(page.getByRole("button", { name: "设置密钥" })).toBeVisible();

	// 页面开着时被降级成编辑者；页面回到前台时重新读「我能进的项目」，范围跟着变。
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.member("default", await accounts.userNamed("dana"), "editor");
	} finally {
		await accounts.close();
	}
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await expect(
		page.getByRole("region", { name: "查看和管理项目密钥要这个项目的「管理」范围" }),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "设置密钥" })).toHaveCount(0);
});
