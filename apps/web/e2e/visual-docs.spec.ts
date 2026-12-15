// 视觉回归：开发文档页。基线在 e2e/__screenshots__/visual-docs.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test.describe("开发文档", () => {
	// 固定的文档、地址和版本号：替换出来的内容不随端口和发版变化。
	test.use({
		controlPlaneOptions: {
			docsDir: fileURLToPath(new URL("./docs-fixture", import.meta.url)),
			publicHttpUrl: "http://sfly.example:8080",
			version: "1.2.3",
			minAgentVersion: "0.0.0",
		},
	});

	const openDocs = async (page: Page) => {
		await page.goto("/docs/quickstart");
		await expect(page.getByRole("article", { name: "快速开始" }).getByRole("table")).toBeVisible();
	};

	test("文档页", async ({ page }) => {
		await openDocs(page);
		await expect(page).toHaveScreenshot("docs.png");
	});

	// 应用只有深色主题（tokens.css 的 color-scheme: dark），系统偏好浅色时也要可读。
	test("系统偏好浅色时的文档页", async ({ page }) => {
		await page.emulateMedia({ colorScheme: "light" });
		await openDocs(page);
		await expect(page).toHaveScreenshot("docs-light-scheme.png");
	});

	// 最小支持宽度（docs/DESIGN-SYSTEM.md：1280）：长命令在代码块里横向滚动，不撑宽页面。
	test("窄屏下的文档页", async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 800 });
		await openDocs(page);
		await expect(page).toHaveScreenshot("docs-narrow.png");
	});
});

// 本地账号与登录（ADR 0029，#490）：登录页、初始化页、账号菜单、修改密码弹窗。
