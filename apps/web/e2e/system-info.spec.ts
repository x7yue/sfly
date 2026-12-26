import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 账号菜单里的「系统信息」页（#503）：历史运行改成写入时打码的进度。入口和页面只给平台管理员，接口同样只认平台管理员的登录。

/** 顶栏右上角的账号菜单：按钮的名字是登录的人的显示名。 */
const accountMenu = (page: Page, name: string) =>
	page.getByRole("complementary", { name: "侧边栏" }).getByRole("button", { name });

test("平台管理员：账号菜单进系统信息，看到历史运行迁移的进度", async ({ page }) => {
	await page.goto("/");
	await accountMenu(page, "tester").click();
	await page.getByRole("menuitem", { name: "系统信息" }).click();
	await expect(page).toHaveURL(/\/system$/);
	await expect(
		page.getByRole("heading", { name: "历史运行的 secret 值改成写入时打码" }),
	).toBeVisible();
	await expect(page.getByText("全部处理完了。")).toBeVisible();
	// 13-D：标题旁状态胶囊（已完成 ok），页头右侧「立即刷新」次按钮（页面上没有主按钮）。
	await expect(page.locator('[data-status="ok"]', { hasText: "已完成" })).toBeVisible();
	await expect(page.getByRole("button", { name: "立即刷新" })).toBeVisible();
	await expect(page.locator('#main button[data-variant="primary"]')).toHaveCount(0);
	for (const label of ["已是写入时打码", "等着处理", "还在跑", "在等 Agent 交还", "处理失败"]) {
		await expect(page.getByText(label, { exact: true })).toBeVisible();
	}
	await expect(page.getByRole("table", { name: "在等哪些 Agent 交还" })).toHaveCount(0);
});

test("有运行在等 Agent 交还：列出在等哪些 Agent、各挡住几个运行、在不在线", async ({ page }) => {
	// 真实环境里要有升级之前、尝试还在一台不重连的 Agent 手上的运行；这里只看页面怎么显示，接口的返回直接给。
	await page.route("**/api/admin/secret-migration", (route) =>
		route.fulfill({
			json: {
				migrated: 12,
				pending: 0,
				running: 1,
				held: 3,
				held_by: [
					{ project: "default", agent: "lab-01", runs: 2, online: false, last_seen_at: null },
					{
						project: "ops",
						agent: "lab-02",
						runs: 1,
						online: true,
						last_seen_at: "2026-11-20T08:00:00.000Z",
					},
				],
				failed_runs: 0,
				failures: 0,
				last_failure: null,
			},
		}),
	);
	await page.goto("/system");
	await expect(page.getByText("还没处理完。")).toBeVisible();
	await expect(page.locator('[data-status="running"]', { hasText: "进行中" })).toBeVisible();
	const table = page.getByRole("table", { name: "在等哪些 Agent 交还" });
	await expect(table.getByRole("row")).toHaveCount(3);
	await expect(table.getByRole("row", { name: /lab-01/ })).toContainText("2");
	await expect(table.getByRole("row", { name: /lab-01/ })).toContainText("不在线");
	await expect(table.getByRole("row", { name: /lab-01/ })).toContainText("没有记录");
	await expect(table.getByRole("row", { name: /lab-02/ })).toContainText("ops");
	await expect(table.getByRole("row", { name: /lab-02/ })).toContainText("在线");
});

test("不是平台管理员：账号菜单里没有入口，直接打开页面写明没有权限、不请求进度接口", async ({
	page,
	controlPlane,
}) => {
	await signInAs(page.context(), controlPlane, { login: "bob", role: "project_admin" });
	await page.goto("/");
	await accountMenu(page, "bob").click();
	await expect(page.getByRole("menuitem", { name: "修改密码…" })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: "系统信息" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	// 直接打开地址：和菜单同一个判断，页面写明没有权限，不渲染进度、不请求进度接口（不靠接口拒绝）。
	const requested: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/api/admin/secret-migration")) requested.push(request.url());
	});
	await page.goto("/system");
	await expect(page.getByRole("region", { name: "没有权限" })).toBeVisible();
	await expect(page.getByText("系统信息只有平台管理员能看")).toBeVisible();
	await expect(page.getByText("历史运行的 secret 值改成写入时打码")).toHaveCount(0);
	// 渲染了进度就会在挂上时立刻请求：页面的请求都结束之后，仍然没有请求过。
	await page.waitForLoadState("networkidle");
	expect(requested).toEqual([]);
});
