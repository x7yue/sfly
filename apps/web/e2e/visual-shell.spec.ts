// 视觉回归：外壳（命令面板、快捷键面板、折叠的侧边栏）。基线在 e2e/__screenshots__/visual-shell.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { expect, test } from "./fixtures";
import { createScenario } from "./support";
import { settleDialog, twoAgents } from "./visual-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("命令面板", async ({ page, controlPlane }) => {
	await createScenario(controlPlane, "日终数据处理");
	await createScenario(controlPlane, "撮合压测");
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette.getByRole("group", { name: "运行场景" })).toBeVisible();
	await settleDialog(palette);
	await expect(page).toHaveScreenshot("command-palette.png");
});

test("快捷键面板", async ({ page }) => {
	// 1440×900（默认的视口）：宽到排五列，整个面板放得下、不需要滚动。
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理" })).toBeVisible();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.keyboard.press("?");
	const dialog = page.getByRole("dialog", { name: "快捷键" });
	await expect(dialog).toBeVisible();
	await expect
		.poll(() =>
			dialog.locator("div.overflow-y-auto").evaluate((el) => el.scrollHeight - el.clientHeight),
		)
		.toBeLessThanOrEqual(0);
	await settleDialog(dialog);
	await expect(page).toHaveScreenshot("shortcuts.png");
});

test("折叠的侧边栏", async ({ page, connectAgent }) => {
	await twoAgents(connectAgent);
	await page.goto("/agents");
	await page.getByRole("button", { name: "折叠侧边栏" }).click();
	await expect(page.getByRole("button", { name: "展开侧边栏" })).toBeVisible();
	await page.mouse.move(800, 600); // 不停在侧边栏上，避免截到悬浮提示
	await expect(page).toHaveScreenshot("sidebar-collapsed.png");
});

/** 场景列表的固定数据：运行中、最近失败、带子流程且 Agent 离线、还没有版本的场景。 */
