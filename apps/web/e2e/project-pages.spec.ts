import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";

// 项目的管理页（项目设置、项目令牌、项目密钥）从项目切换菜单进，账号菜单只放个人的；命令面板能搜到这几页和个人令牌（#1076）。
// 项目令牌、项目密钥连读都要「管理」范围：没有的人菜单里、命令面板里都不列。

const palette = async (page: Page, query: string) => {
	await page.keyboard.press("Control+k");
	const dialog = page.getByRole("dialog", { name: "命令面板" });
	await expect(dialog).toBeVisible();
	await dialog.getByRole("combobox").fill(query);
	return dialog;
};

test("项目管理员：命令面板搜「令牌」「密钥」「设置」都能找到并进去；项目切换菜单用键盘也能进项目令牌", async ({
	page,
}) => {
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();

	const dialog = await palette(page, "令牌");
	await expect(dialog.getByRole("option", { name: "项目令牌" })).toBeVisible();
	await expect(dialog.getByRole("option", { name: "个人令牌" })).toBeVisible();
	await dialog.getByRole("option", { name: "个人令牌" }).click();
	await expect(page).toHaveURL(/\/account\/tokens$/);
	await expect(page.getByRole("heading", { name: "个人令牌", exact: true })).toBeVisible();

	await palette(page, "密钥");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/p\/default\/secrets$/);
	await expect(page.getByRole("heading", { name: "项目密钥", exact: true })).toBeVisible();

	await palette(page, "项目设置");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/p\/default\/settings$/);
	// 地址先变、路由切换（React transition）后提交：等设置页渲染出来，后面的操作才对新的外壳生效。
	await expect(page.getByRole("heading", { name: "项目设置", exact: true })).toBeVisible();

	// 键盘：项目切换菜单里往下走到「项目令牌」回车。
	const switcher = page.getByRole("button", { name: /切换项目/ });
	await switcher.focus();
	await page.keyboard.press("Enter");
	const tokens = page.getByRole("menuitem", { name: "项目令牌" });
	await expect(tokens).toBeVisible();
	for (let i = 0; i < 10 && !(await tokens.evaluate((el) => el === document.activeElement)); i++) {
		await page.keyboard.press("ArrowDown");
	}
	await expect(tokens).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/p\/default\/tokens$/);
});

test("编辑者：命令面板里有项目设置和个人令牌，没有项目令牌、项目密钥", async ({
	page,
	controlPlane,
}) => {
	await signInAs(page.context(), controlPlane, { login: "bob", role: "editor" });
	await page.goto("/p/default");
	await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
	const dialog = await palette(page, "令牌");
	await expect(dialog.getByRole("option", { name: "个人令牌" })).toBeVisible();
	await expect(dialog.getByRole("option", { name: "项目令牌" })).toHaveCount(0);
	await dialog.getByRole("combobox").fill("密钥");
	await expect(dialog.getByRole("option", { name: "项目密钥" })).toHaveCount(0);
	await dialog.getByRole("combobox").fill("设置");
	await expect(dialog.getByRole("option", { name: "项目设置" })).toBeVisible();
});
