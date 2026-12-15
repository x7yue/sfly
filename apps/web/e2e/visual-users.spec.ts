import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// 用户管理页（#1090）的视觉回归：基线放在 e2e/__screenshots__/visual-users.spec.ts。
// 固定的浏览器环境与其它 visual-*.spec.ts 一样（见 playwright.config.ts）；用户的建立时间由手动时钟给出，每次一样。
test.use({ controlPlaneOptions: { publicHttpUrl: "http://sfly.example:8080", version: "0.1.0" } });

/** 平台管理员自己、一个普通用户、一个平台管理员、一个已停用的（页面里的同源请求，带着浏览器的登录 Cookie）。 */
async function seedUsers(page: Page, advance: (ms: number) => void) {
	const call = (path: string, body?: object) =>
		page.evaluate(
			async ([url, payload]) => {
				const response = await fetch(`/api${url}`, {
					method: "POST",
					// 没有请求体时不带 content-type（带了控制面按 JSON 解析空体，回 400）。
					...(payload
						? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
						: {}),
				});
				return (await response.json()) as { id: string };
			},
			[path, body] as const,
		);
	const password = "visual-password-1";
	advance(60_000);
	await call("/users", { login_name: "xiaowang", display_name: "小王", password });
	advance(60_000);
	await call("/users", {
		login_name: "ops_lead",
		display_name: "运维负责人",
		password,
		is_platform_admin: true,
	});
	advance(60_000);
	const gone = await call("/users", { login_name: "leaver", display_name: "已离职", password });
	await call(`/users/${gone.id}/disable`);
}

test("用户页：平台管理员看到全部用户、角色和状态", async ({ page, clock }) => {
	await page.goto("/");
	await seedUsers(page, (ms) => clock.advance(ms));
	await page.goto("/admin/users");
	await expect(page.locator('[data-user="leaver"]')).toContainText("已停用");
	await expect(page).toHaveScreenshot("users.png");
});

test("建用户弹窗：校验提示和平台管理员的说明", async ({ page }) => {
	await page.goto("/admin/users");
	await page.getByRole("button", { name: "建用户" }).click();
	const dialog = page.getByRole("dialog", { name: "建用户" });
	await dialog.getByLabel("登录名").fill("Bad-Name");
	await dialog.getByLabel(/^初始密码/).fill("short");
	await dialog.getByLabel(/^再输入一遍初始密码/).fill("other");
	await dialog.getByRole("button", { name: "建用户" }).click();
	await expect(dialog.getByText("两次输入的密码不一致")).toBeVisible();
	await expect(page).toHaveScreenshot("users-create-dialog.png");
});
