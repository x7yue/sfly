// 视觉回归：控制台。基线在 e2e/__screenshots__/visual-dashboard.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { expect, test } from "./fixtures";
import { setFocusItems } from "./focus-support";
import { publishPackage } from "./support";
import { focusWallRun, longChainRun, manyRuns, seedWall } from "./wall-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("控制台", async ({ page, controlPlane, connectAgent, clock }) => {
	const { stress, orders } = await seedWall({ page, controlPlane, connectAgent, clock });
	// 撮合压测的 probe 在执行中、verify 失败（来源节点失败，有异常）；订单链路失败，带关注项的最终值。
	await setFocusItems(controlPlane, stress, [
		{ node_id: "probe", chart: "level" },
		{ node_id: "probe", chart: "total" },
		{ node_id: "verify", chart: "level" },
		{ node_id: "verify", chart: "total" },
	]);
	await setFocusItems(controlPlane, orders, [
		{ node_id: "submit", chart: "level" },
		{ node_id: "submit", chart: "total" },
	]);
	// 页面在外壳里滚动，整页截图截不到：窗口加高，让失败行的最终值也在画面里。
	await page.setViewportSize({ width: 1440, height: 1100 });
	await page.goto("/p/default");
	await expect(
		page.getByRole("region", { name: "最近结束", exact: true }).locator("li[data-run-status]"),
	).toHaveCount(2);
	await expect(page.getByRole("region", { name: "关注项", exact: true })).toContainText(
		"2 项需要注意",
	);
	await expect(
		page.getByRole("region", { name: "最近结束", exact: true }).getByRole("group"),
	).toHaveCount(2);
	await expect(
		page.getByRole("region", { name: "场景", exact: true }).getByRole("link"),
	).toHaveCount(6);
	// 运行 ID 是随机的，遮住。
	await expect(page).toHaveScreenshot("dashboard.png", {
		mask: [page.locator('[data-slot="run-id"]')],
	});
});

test("控制台：关注项读数按运行块的宽度放 3 格，有异常的排在最前，其余写「还有 N 个关注项」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await focusWallRun(controlPlane, agent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/p/default");
	const readout = page.getByRole("list", { name: "关注项读数" });
	await expect(readout.getByRole("link")).toHaveCount(4);
	await expect(readout).toContainText("还有 4 个关注项");
	await expect(page).toHaveScreenshot("dashboard-focus-1280.png", {
		mask: [page.locator('[data-slot="run-id"]')],
	});
});

test("控制台：全新环境的「开始使用」", async ({ page }) => {
	await page.goto("/p/default");
	await expect(page.getByRole("region", { name: "开始使用", exact: true })).toContainText(
		"还没有 Agent 连接",
	);
	await expect(page).toHaveScreenshot("dashboard-empty.png");
});

test("控制台：「开始使用」第 1、2 步已完成，白色按钮在第 3 步", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await connectAgent({ name: "verify-agent", slots: 2 });
	await publishPackage(controlPlane);
	await page.goto("/p/default");
	await expect(page.locator('[data-step="scenario"]')).toHaveAttribute("data-state", "next");
	await expect(page).toHaveScreenshot("dashboard-empty-progress.png");
});

test("控制台：多个运行时换成紧凑行，点开一行展开成运行块；Agent 很多时只列要看的，其余合并成「N 台空闲」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 8 });
	// 另外 6 台：3 台在线空闲，1 台离线，1 台版本不一致，1 台还在准备环境。
	for (const name of ["agent-b", "agent-c", "agent-d"]) await connectAgent({ name, slots: 4 });
	await (await connectAgent({ name: "agent-e", slots: 4 })).disconnect();
	await connectAgent({ name: "agent-f", slots: 4, agentVersion: "0.0.1" });
	await connectAgent({ name: "agent-g", slots: 4 }, { preparing: true });
	await publishPackage(controlPlane);
	await manyRuns(controlPlane, agent, clock, 7);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/p/default");
	const left = page.getByRole("region", { name: "正在运行", exact: true });
	await left.getByRole("button", { name: /浸泡 06/ }).click();
	await expect(left.getByRole("region", { name: "浸泡 06", exact: true })).toBeVisible();
	await expect(left.getByRole("button", { expanded: false })).toHaveCount(6);
	const agents = page.getByRole("region", { name: "Agent", exact: true });
	await expect(agents.getByRole("heading", { level: 3 })).toHaveText([
		"agent-a",
		"agent-e",
		"agent-f",
		"agent-g",
	]);
	await expect(agents).toContainText("3 台空闲");
	await expect(page).toHaveScreenshot("dashboard-many.png", {
		mask: [page.locator('[data-slot="run-id"]')],
	});
});

test("控制台：30 个节点的长链只画当前站附近几站，其余折成「已完成 N 个」「还有 N 个」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 4 });
	await publishPackage(controlPlane);
	await longChainRun(controlPlane, agent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/p/default");
	const lines = page.getByRole("list", { name: "各链进度" });
	await expect(lines).toContainText("已完成 15 个");
	await expect(lines).toContainText("还有 13 个");
	await expect(page).toHaveScreenshot("dashboard-long-chain.png", {
		mask: [page.locator('[data-slot="run-id"]')],
	});
});
