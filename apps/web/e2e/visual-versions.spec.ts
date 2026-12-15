// 视觉回归：版本历史与保存冲突。基线在 e2e/__screenshots__/visual-versions.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { createEditorScenario, nodeCard } from "./editor-support";
import { expect, test } from "./fixtures";
import { saveSecondVersion, showCanvases, twoVersions } from "./versions-support";
import { twoAgents } from "./visual-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("版本历史：首屏是差异，展开对照画布后改动的节点有标记", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await twoAgents(connectAgent);
	const id = await twoVersions(controlPlane, clock);
	await page.goto(`/orchestrations/${id}/versions`);
	await page.mouse.move(700, 880);
	await expect(page).toHaveScreenshot("versions.png"); // 画布收起（#813）
	await showCanvases(page);
	await expect(page.locator('[data-diff-mark="added"]')).toBeVisible();
	await expect(page).toHaveScreenshot("versions-canvases.png");
});

test("保存冲突弹窗", async ({ page, controlPlane, connectAgent, clock }) => {
	await twoAgents(connectAgent);
	const id = await createEditorScenario(controlPlane);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "sub_ping").click();
	await page.getByRole("tab", { name: "执行" }).click();
	await page.getByRole("switch", { name: "always" }).click();
	clock.advance(5 * 60_000);
	await saveSecondVersion(controlPlane, id, "bob");
	await page.keyboard.press("Control+s");
	const dialog = page.getByRole("dialog", { name: "保存被拦截：场景已有更新的版本" });
	await expect(dialog).toContainText("+ report");
	await page.mouse.move(700, 880);
	await expect(page).toHaveScreenshot("editor-conflict.png");
});
