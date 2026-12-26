// 视觉回归：03 工作台。基线在 e2e/__screenshots__/visual-dashboard.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { expect, test } from "./fixtures";
import { createScenario, failRun, publishPackage, scenarioUsing } from "./support";
import { manyRuns, seedWall } from "./wall-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

/** 运行号取运行 ID 的前 4 位（随机），运行中卡的说明也带同一个号：截图时遮住。 */
const masks = (page: import("@playwright/test").Page) => [
	page.locator('[data-testid="run-status"]'),
	page.locator('[data-kpi="running"] .truncate'),
];

test("工作台：有运行后的 03-A 运行概览（KPI 4 卡与最近运行表）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	// 巡检成功、订单链路失败、夜间巡检排队中、撮合压测运行中：最近运行表里四种状态都有。
	await seedWall({ page, controlPlane, connectAgent, clock });
	// 默认桌面视口 1920×1080（playwright.config.ts）；1280×800 的下限抽检在另一条用例里。
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/p/default");
	await expect(page.getByTestId("run-summary")).toBeVisible();
	await expect(page.locator('[data-slot="kpi-card"]')).toHaveCount(4);
	await expect(page.getByTestId("run-summary").locator("tbody tr")).toHaveCount(4);
	await expect(page.locator('[data-kpi="running"]')).toContainText("2");
	await expect(page).toHaveScreenshot("dashboard.png", {
		mask: masks(page),
	});
});

test("工作台：最近运行最多列 6 行，1280 宽下仍是四列 KPI", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 8 });
	await publishPackage(controlPlane);
	await manyRuns(controlPlane, agent, clock, 7);
	await page.clock.setFixedTime(clock.now());
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/p/default");
	const rows = page.getByTestId("run-summary").locator("tbody tr");
	await expect(rows).toHaveCount(6);
	await expect(page.locator('[data-kpi="running"]')).toContainText("7");
	await expect(page).toHaveScreenshot("dashboard-1280.png", {
		mask: masks(page),
	});
});

test("工作台：全新环境的 03-B 首次使用空态", async ({ page }) => {
	await page.goto("/p/default");
	await expect(page.getByTestId("getting-started")).toContainText("还没有运行记录");
	await expect(page.getByTestId("run-summary")).toHaveCount(0);
	await expect(page).toHaveScreenshot("dashboard-empty.png");
});

test("工作台：「开始使用」第 1、2 步已完成，第 3 步是下一步", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "verify-agent", slots: 2 });
	await publishPackage(controlPlane);
	await page.goto("/p/default");
	const prep = (no: string) =>
		page.locator(`[data-testid="getting-started"] [data-prep-no="${no}"]`);
	await expect(prep("01")).toHaveAttribute("data-prep-state", "ready");
	await expect(prep("02")).toHaveAttribute("data-prep-state", "ready");
	await expect(prep("03")).toHaveAttribute("data-prep-state", "next");
	await expect(page).toHaveScreenshot("dashboard-empty-progress.png");
});

test("工作台：已结束的运行（没有运行中的运行，运行中卡写「当前没有运行」）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "verify-agent", slots: 2 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("verify-agent"));
	await failRun(controlPlane, agent, scenario);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/p/default");
	await expect(page.locator('[data-kpi="running"]')).toContainText("当前没有运行");
	await expect(page.getByTestId("run-summary").locator("tbody tr")).toHaveCount(1);
	await expect(page).toHaveScreenshot("dashboard-settled.png", {
		mask: [page.locator('[data-testid="run-status"]')],
	});
});
