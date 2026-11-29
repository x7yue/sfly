import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 项目设置里的「项目密钥」页（#503 的第 1 个 PR）：设置、替换、删除；值只进不出，页面上任何时候都看不到它；
// 账号菜单里的入口只给有「管理」范围的人。

const VALUE = "fake-console-secret-58a1c2";

/** 顶栏右上角的账号菜单：按钮的名字是登录的人的显示名。 */
const accountMenu = (page: Page, name: string) =>
	page.getByRole("banner").getByRole("button", { name });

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
	await page.route("**/api/projects/default/secrets", (route) =>
		route.request().method() === "GET"
			? route.fulfill({
					json: { secrets: [{ name: ".", created_at: at, updated_at: at, updated_by: "旧人" }] },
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

test("账号菜单里的「项目密钥」只给有「管理」范围的人；编辑者直接打开页面看到的是 403 的原因", async ({
	page,
	controlPlane,
}) => {
	await page.goto("/");
	await accountMenu(page, "tester").click();
	await page.getByRole("menuitem", { name: "项目密钥" }).click();
	await expect(page).toHaveURL(/\/projects\/default\/secrets$/);

	await signInAs(page.context(), controlPlane, { login: "bob", role: "editor" });
	await page.goto("/");
	await accountMenu(page, "bob").click();
	await expect(page.getByRole("menuitem", { name: "修改密码…" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "项目密钥" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await page.goto("/projects/default/secrets");
	await expect(page.getByText("无法加载项目密钥")).toBeVisible();
	await expect(page.getByText(/管理/).first()).toBeVisible();
});
