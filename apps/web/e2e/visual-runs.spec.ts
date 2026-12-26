// 视觉回归：运行记录页。基线在 e2e/__screenshots__/visual-runs.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { expect, test } from "./fixtures";
import { advance, seedRunRecords } from "./run-records";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("运行记录", async ({ page, controlPlane, connectAgent, clock }) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await seedRunRecords(controlPlane, clock, agent);
	await advance(clock, agent, 42_000);
	await page.goto("/runs");
	// 进行中的 2 次和已结束的 4 次在同一张单表里（加上表头一行，共 7 行）。
	const table = page.getByRole("table", { name: "历史运行" });
	await expect(table.getByRole("row")).toHaveCount(7);
	// 状态列外层 span 带 data-status（运行原始状态），里面是状态胶囊。
	const rowStatus = (status: string) => table.locator(`td > span[data-status="${status}"]`);
	await expect(rowStatus("running")).toHaveCount(2);
	await expect(rowStatus("failed")).toHaveCount(1);
	await expect(rowStatus("success")).toHaveCount(2);
	await expect(rowStatus("cancelled")).toHaveCount(1);
	// 运行 ID 是随机的，遮住。
	await expect(page).toHaveScreenshot("runs.png", {
		fullPage: true,
		mask: [page.locator('[data-slot="run-id"]')],
	});
});

test("运行记录为空", async ({ page }) => {
	await page.goto("/runs");
	await expect(page.getByRole("region", { name: "还没有运行记录" })).toBeVisible();
	await expect(page).toHaveScreenshot("runs-empty.png");
});

/** 等图表工作区加载完（目录与各组的序列）。 */
