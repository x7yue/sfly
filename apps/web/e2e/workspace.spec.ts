// 03 工作台：03-B 首次使用的空态与 03-A 运行概览。
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createScenario, failRun, publishPackage, scenarioUsing } from "./support";

/** 整个页面上的 accent 主按钮：每屏最多一个。 */
const primaryButtons = (page: Page) => page.locator('[data-variant="primary"]');
const prep = (page: Page, no: string) =>
	page.locator(`[data-testid="getting-started"] [data-prep-no="${no}"]`);

test("全新环境：工作台是 03-B 首次使用空态，面板内唯一主按钮「新建场景」，不写「暂无数据」", async ({
	page,
}) => {
	await page.goto("/p/default");

	await expect(page.getByRole("heading", { level: 1, name: "工作台" })).toBeVisible();
	const header = page.getByRole("heading", { level: 1, name: "工作台" }).locator("..");
	await expect(header).toContainText("default · 首次使用");
	await expect(page.getByTestId("run-summary")).toHaveCount(0);

	const panel = page.getByTestId("getting-started");
	await expect(panel).toBeVisible();
	await expect(panel.getByRole("heading", { level: 2 })).toHaveText("还没有运行记录");
	await expect(panel).toContainText("先把节点连成一个场景并运行一次");
	await expect(page.getByText("暂无数据")).toHaveCount(0);

	// 面板内唯一 accent 主按钮；页头上没有第二个。
	await expect(primaryButtons(page)).toHaveCount(1);
	await expect(panel.getByRole("button", { name: "新建场景" })).toHaveAttribute(
		"data-variant",
		"primary",
	);

	// 三条准备项：01、02 是「去处理」，03 是「下一步」。
	await expect(prep(page, "01")).toHaveAttribute("data-prep-state", "todo");
	await expect(prep(page, "02")).toHaveAttribute("data-prep-state", "todo");
	await expect(prep(page, "03")).toHaveAttribute("data-prep-state", "next");
	await expect(prep(page, "01")).toContainText("去处理");
	await expect(prep(page, "02")).toContainText("去处理");
	await expect(prep(page, "03")).toContainText("下一步");
	await expect(prep(page, "01")).toHaveAttribute("href", /\/p\/default\/agents$/);
	await expect(prep(page, "02")).toHaveAttribute("href", /\/p\/default\/packages$/);

	await panel.getByRole("button", { name: "新建场景" }).click();
	await expect(page.getByRole("dialog", { name: "新建场景" })).toBeVisible();
});

test("已连接 Agent 也发布了节点包：前两条准备项变成已就绪，第 3 条仍是下一步", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "verify-agent", slots: 2 });
	await publishPackage(controlPlane);
	await page.goto("/p/default");

	const panel = page.getByTestId("getting-started");
	await expect(panel).toBeVisible();
	await expect(prep(page, "01")).toHaveAttribute("data-prep-state", "ready");
	await expect(prep(page, "02")).toHaveAttribute("data-prep-state", "ready");
	await expect(prep(page, "03")).toHaveAttribute("data-prep-state", "next");
	await expect(prep(page, "01")).toContainText("已就绪");
	await expect(prep(page, "02")).toContainText("已就绪");
	await expect(prep(page, "02")).toContainText("demo-checks v1.2.0");
	await expect(primaryButtons(page)).toHaveCount(1);
});

test("有运行后：工作台是 03-A，页头唯一主按钮，4 张 KPI 卡取真实口径，最近运行表带状态胶囊与行链接", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "verify-agent", slots: 2 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("verify-agent"));
	const runId = await failRun(controlPlane, agent, scenario);
	await page.goto("/p/default");

	await expect(page.getByRole("heading", { level: 1, name: "工作台" })).toBeVisible();
	const pageHeader = page.getByRole("heading", { level: 1, name: "工作台" }).locator("..");
	await expect(pageHeader).toContainText("default · 最近更新");
	await expect(page.getByTestId("getting-started")).toHaveCount(0);
	await expect(page.getByTestId("run-summary")).toBeVisible();

	// 页头上唯一的主按钮。
	await expect(primaryButtons(page)).toHaveCount(1);
	await expect(pageHeader.getByRole("button", { name: "新建场景" })).toHaveAttribute(
		"data-variant",
		"primary",
	);

	// 4 张 KPI 卡都取控制台统计（最近 24 小时窗口）里已有的数字：窗口内只有 1 次失败的运行，
	// 所以今日运行是 1、成功率 0.0%、还没有成功的运行（平均耗时「—」）；页面上不再出现「口径待定」。
	const cards = page.locator('[data-slot="kpi-card"]');
	await expect(cards).toHaveCount(4);
	await expect(cards.locator(".text-meta")).toHaveText([
		"运行中",
		"今日运行",
		"成功率",
		"平均耗时",
	]);
	await expect(page.locator('[data-kpi="running"]')).toContainText("当前没有运行");
	await expect(page.locator('[data-kpi="today"]')).toContainText("最近 24 小时 · 已结束");
	await expect(page.locator('[data-kpi="successRate"]')).toContainText("0.0%");
	await expect(page.locator('[data-kpi="avgDuration"]')).toContainText("—");
	await expect(page.locator('[data-kpi="avgDuration"]')).toContainText("还没有成功的运行");
	await expect(page.getByTestId("run-summary")).not.toContainText("口径待定");

	// 双栏：左侧状态分布摘要条，右侧信息轨（需要关注 / Agent 槽位与在线状态 / 快捷入口）。
	await expect(page.getByRole("heading", { level: 2, name: "近期运行状态分布" })).toBeVisible();
	const rail = page.getByRole("complementary", { name: "工作台信息" });
	await expect(rail.getByRole("heading", { level: 2, name: "需要关注" })).toBeVisible();
	await expect(rail.getByRole("heading", { level: 2, name: "Agent 槽位与在线状态" })).toBeVisible();
	await expect(rail.getByRole("heading", { level: 2, name: "快捷入口" })).toBeVisible();

	// 最近运行表：表头 7 列，一行失败运行，状态胶囊、耗时、触发人、开始时间与行链接。
	const table = page.getByTestId("run-summary").locator("table");
	const header = table.locator("thead tr");
	await expect(header.locator("th")).toHaveText([
		"运行号",
		"场景",
		"状态",
		"耗时",
		"触发人",
		"开始时间",
		"操作",
	]);
	const rows = table.locator("tbody tr");
	await expect(rows).toHaveCount(1);
	const row = rows.first();
	await expect(row).toContainText("巡检");
	await expect(row.locator('[data-slot="status-capsule"]')).toContainText("失败");
	await expect(row).toContainText("tester");
	await expect(row.locator('[data-testid="run-status"]')).toHaveAttribute(
		"href",
		new RegExp(`/p/default/runs/${runId}$`),
	);
	await expect(row.getByRole("link", { name: "查看" })).toHaveAttribute(
		"href",
		new RegExp(`/p/default/runs/${runId}$`),
	);
	await expect(row.getByRole("button", { name: "重试" })).toBeVisible();
	await expect(page.getByRole("link", { name: "查看全部运行" })).toHaveAttribute(
		"href",
		/p\/default\/runs$/,
	);

	// 1280×800：双栏自然收成单列，没有横向溢出。
	await page.setViewportSize({ width: 1280, height: 800 });
	await expect
		.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
		.toBe(true);
	const box = (locator: ReturnType<Page["locator"]>) =>
		locator.evaluate((el) => {
			const r = el.getBoundingClientRect();
			return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width) };
		});
	const mainColumn = page.locator('section[aria-labelledby="workspace-recent-runs"]');
	const stacked = {
		main: await box(mainColumn),
		rail: await box(page.getByRole("complementary", { name: "工作台信息" })),
	};
	expect(stacked.rail.y).toBeGreaterThan(stacked.main.y + 200);

	// 1920×1080：满宽双栏——左侧最近运行表占弹性主列，右侧 400px 信息轨与主列顶部对齐。
	await page.setViewportSize({ width: 1920, height: 1080 });
	const wide = {
		main: await box(mainColumn),
		rail: await box(page.getByRole("complementary", { name: "工作台信息" })),
	};
	expect(wide.rail.width).toBe(400);
	expect(wide.rail.x).toBe(wide.main.x + wide.main.width + 16);
	expect(wide.rail.y).toBe(wide.main.y);
	expect(wide.main.width).toBeGreaterThan(1000);
	await expect
		.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
		.toBe(true);
});
