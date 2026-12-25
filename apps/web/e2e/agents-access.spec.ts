// Agent 管理页的接入命令：空状态和「接入 Agent」弹窗里填好控制面地址的 install.sh。

// 控制面版本固定为 1.2.3：与它一致的 Agent 才会被派任务（ADR 0014）。

import { expect, test } from "./fixtures";

test.use({ controlPlaneOptions: { version: "1.2.3" } });

test.describe("接入命令", () => {
	// 控制面配置了对外地址：命令里用它，而不是浏览器访问的地址。
	test.use({ controlPlaneOptions: { publicHttpUrl: "http://sfly.internal:8080" } });
	const command =
		"(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL http://sfly.internal:8080/install.sh | sh -s -- --name <名称>)";

	test("没有 Agent 时显示空状态和填好控制面地址的 install.sh 命令", async ({ page }) => {
		await page.goto("/agents");
		const empty = page.getByRole("region", { name: "还没有 Agent 连接" });
		await expect(empty).toBeVisible();
		const panel = page.getByRole("region", { name: "接入一个新的 Agent" });
		await expect(panel.locator('[data-slot="code-block"]')).toHaveText(command);
	});

	test("「接入 Agent」弹窗显示填好控制面地址的 install.sh 命令", async ({ page, connectAgent }) => {
		await connectAgent({ name: "agent-a" });
		await page.goto("/agents");
		await page.getByRole("button", { name: "接入 Agent" }).click();
		const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
		await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);

		await dialog.getByRole("link", { name: "安装 Agent" }).click();
		await expect(page).toHaveURL(/\/docs\/install-agent$/);
		await expect(page.getByRole("article", { name: "安装 Agent" })).toBeVisible();
	});
});

test("「接入 Agent」弹窗：Esc 关闭后焦点回到按钮", async ({ page, connectAgent }) => {
	await connectAgent({ name: "agent-a" });
	await page.goto("/agents");
	const help = page.getByRole("button", { name: "接入 Agent" });
	await help.click();
	const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
	await expect(dialog).toContainText("install.sh");
	await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(help).toBeFocused();
});
