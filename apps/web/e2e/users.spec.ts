import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 账号菜单里的「用户」页（#1090）：平台管理员列用户、建用户、停用和恢复、重置密码。入口和页面只给平台管理员，接口同样只认平台管理员的登录。
// 密码不进地址、日志、浏览器存储和错误文字；失败时页面不回显密码。

const accountMenu = (page: Page, name: string) =>
	page.getByRole("banner").getByRole("button", { name });

/** 登录接口：用来核对密码真的建好、改好了（不带浏览器的 Cookie）。 */
async function loginStatus(
	controlPlane: { fetch(path: string, init?: RequestInit): Promise<Response> },
	loginName: string,
	password: string,
): Promise<number> {
	const response = await controlPlane.fetch("/auth/login", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ login_name: loginName, password }),
	});
	return response.status;
}

async function fillNewUser(
	page: Page,
	user: { login: string; name: string; password: string; again?: string },
) {
	const dialog = page.getByRole("dialog", { name: "建用户" });
	await dialog.getByLabel("登录名").fill(user.login);
	await dialog.getByLabel("显示名").fill(user.name);
	await dialog.getByLabel("初始密码", { exact: true }).fill(user.password);
	await dialog.getByLabel("再输入一遍初始密码").fill(user.again ?? user.password);
	return dialog;
}

test("平台管理员：账号菜单进用户页，建用户、停用、恢复、重置密码，密码不进地址和浏览器存储", async ({
	page,
	controlPlane,
}) => {
	const password = "first-password-1";
	const reset = "second-password-2";
	await page.goto("/");
	await accountMenu(page, "tester").click();
	await page.getByRole("menuitem", { name: "用户", exact: true }).click();
	await expect(page).toHaveURL(/\/admin\/users$/);
	const table = page.getByRole("table", { name: "用户" });
	await expect(table.locator('[data-user="tester"]')).toContainText("平台管理员");

	// 建用户：提交前先在页面上查（登录名写法、密码长度、两遍一致）。
	await page.getByRole("button", { name: "建用户" }).click();
	let dialog = await fillNewUser(page, {
		login: "Bad-Name",
		name: "小王",
		password: "short",
		again: "different",
	});
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog.getByLabel("登录名")).toBeFocused();
	await expect(dialog.getByText("登录名只能用小写字母、数字和下划线")).toBeVisible();
	await expect(dialog.getByText("密码至少 8 个字符")).toBeVisible();
	await expect(dialog.getByText("两次输入的密码不一致")).toBeVisible();
	// 勾「平台管理员」时写明它能做什么；默认不勾。
	await expect(dialog.getByRole("checkbox", { name: /平台管理员/ })).not.toBeChecked();
	await expect(dialog.getByText("能建、停用用户和重置密码")).toBeVisible();

	await dialog.getByLabel("登录名").fill("xiaowang");
	await dialog.getByLabel("初始密码", { exact: true }).fill(password);
	await dialog.getByLabel("再输入一遍初始密码").fill(password);
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog).toBeHidden();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("普通用户");
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	// 建好之后提示去项目设置里加进项目，带链接。
	const created = page.locator('[data-slot="user-created"]');
	await expect(created).toContainText("去项目设置里把他加进项目");
	await expect(created.getByRole("link")).toHaveAttribute("href", /\/p\/[^/]+\/settings$/);
	expect(await loginStatus(controlPlane, "xiaowang", password)).toBe(200);

	// 重置密码：输两遍；之后旧密码不能登录、新的可以。
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "重置密码" }).click();
	dialog = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await dialog.getByLabel("新密码", { exact: true }).fill(reset);
	await dialog.getByLabel("再输入一遍新密码").fill("not-the-same-1");
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog.getByText("两次输入的密码不一致")).toBeVisible();
	await dialog.getByLabel("再输入一遍新密码").fill(reset);
	await dialog.getByRole("button", { name: "重置密码" }).click();
	await expect(dialog).toBeHidden();
	expect(await loginStatus(controlPlane, "xiaowang", password)).toBe(401);
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(200);

	// 停用要确认：确认之后登不上，列表里写已停用；恢复之后又能登录。
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "停用" }).click();
	dialog = page.getByRole("dialog", { name: /停用 .*？/ });
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "停用" }).click();
	await page
		.getByRole("dialog", { name: /停用 .*？/ })
		.getByRole("button", { name: "停用" })
		.click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("已停用");
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(401);
	await table.locator('[data-user="xiaowang"]').getByRole("button", { name: "恢复" }).click();
	await page
		.getByRole("dialog", { name: /恢复 .*？/ })
		.getByRole("button", { name: "恢复" })
		.click();
	await expect(table.locator('[data-user="xiaowang"]')).toContainText("正常");
	expect(await loginStatus(controlPlane, "xiaowang", reset)).toBe(200);

	// 密码没有进过地址，也没有进浏览器的存储。
	expect(page.url()).not.toContain(password);
	expect(page.url()).not.toContain(reset);
	const stored = await page.evaluate(() =>
		JSON.stringify([
			{ ...localStorage },
			{ ...sessionStorage },
			document.cookie,
			location.href,
			performance.getEntriesByType("resource").map((entry) => entry.name),
		]),
	);
	expect(stored).not.toContain(password);
	expect(stored).not.toContain(reset);
});

test("停用自己、重置自己的密码：照控制面的原因说明，重置的指向「修改密码」", async ({ page }) => {
	await page.goto("/admin/users");
	const row = page.locator('[data-user="tester"]');
	await expect(row).toContainText("你");
	await row.getByRole("button", { name: "停用" }).click();
	const disable = page.getByRole("dialog", { name: /停用 .*？/ });
	await disable.getByRole("button", { name: "停用" }).click();
	await expect(disable.getByRole("alert")).toContainText("不能停用自己");
	await disable.getByRole("button", { name: "取消" }).click();

	await row.getByRole("button", { name: "重置密码" }).click();
	const reset = page.getByRole("dialog", { name: /重置 .* 的密码/ });
	await reset.getByLabel("新密码", { exact: true }).fill("whatever-password-1");
	await reset.getByLabel("再输入一遍新密码").fill("whatever-password-1");
	await reset.getByRole("button", { name: "重置密码" }).click();
	const alert = reset.getByRole("alert");
	await expect(alert).toContainText("不能重置自己的密码");
	await expect(alert).toContainText("修改密码");
	// 失败后不回显：两个密码框清空了，错误文字里没有密码。
	await expect(reset.getByLabel("新密码", { exact: true })).toHaveValue("");
	await expect(reset.getByLabel("再输入一遍新密码")).toHaveValue("");
	await expect(alert).not.toContainText("whatever-password-1");
});

test("建用户失败（登录名已经有人用）：写明原因，不回显密码", async ({ page }) => {
	const password = "dup-password-123";
	await page.goto("/admin/users");
	await page.getByRole("button", { name: "建用户" }).click();
	const dialog = await fillNewUser(page, { login: "tester", name: "重名", password });
	await dialog.getByRole("button", { name: "建用户" }).click();
	const alert = dialog.getByRole("alert");
	await expect(alert).toContainText("这个登录名已经有人用了");
	await expect(alert).not.toContainText(password);
	await expect(dialog.getByLabel("初始密码", { exact: true })).toHaveValue("");
	await expect(dialog.getByLabel("再输入一遍初始密码")).toHaveValue("");
	await expect(dialog.getByLabel("登录名")).toHaveValue("tester");
	await expect(page.locator("body")).not.toContainText(password);
	expect(page.url()).not.toContain(password);
});

test("不是平台管理员：账号菜单里没有入口，直接打开页面写明没有权限、不请求用户接口", async ({
	page,
	controlPlane,
}) => {
	await signInAs(page.context(), controlPlane, { login: "bob", role: "project_admin" });
	await page.goto("/");
	await accountMenu(page, "bob").click();
	await expect(page.getByRole("menuitem", { name: "修改密码…" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "用户", exact: true })).toHaveCount(0);
	await page.keyboard.press("Escape");
	const requested: string[] = [];
	page.on("request", (request) => {
		if (/\/api\/users(\/|\?|$)/.test(request.url())) requested.push(request.url());
	});
	await page.goto("/admin/users");
	await expect(page.getByRole("region", { name: "没有权限" })).toBeVisible();
	await expect(page.getByText("用户管理只有平台管理员能用")).toBeVisible();
	await expect(page.getByRole("button", { name: "建用户" })).toHaveCount(0);
	await expect(page.getByRole("table", { name: "用户" })).toHaveCount(0);
	await page.waitForLoadState("networkidle");
	expect(requested).toEqual([]);
	// 服务端自己也拒绝：页面不是边界。
	const direct = await page.request.get("/api/users");
	expect(direct.status()).toBe(403);
});
