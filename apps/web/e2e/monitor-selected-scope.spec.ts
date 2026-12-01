import type { Page } from "@playwright/test";
import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { metricPackage, openMonitor, pingPoints, runningScenario } from "./monitor-scenario";
import { createScenario, publishPackage, triggerRun } from "./support";

// 运行监控详情选中节点之后（#810）：图表组里状态、节点名、节点类型、Agent 只写一次（在组标题行上，摘要不重复）；
// 选中和节点筛选是两套范围，图表工具栏和底部面板都写明「已选中」哪个节点，筛选按钮照旧写筛选的范围。

const workspace = (page: Page) => page.getByRole("region", { name: "图表工作区" });
const timeline = (page: Page) => page.getByRole("region", { name: "链路时间线" });
const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });
const group = (page: Page, node: string) =>
	workspace(page).getByRole("region", { name: `${node} 的图表` });

test("选中节点后，状态、节点名、节点类型、Agent 在这一组里各只出现一次；摘要写标题行没有的", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await timeline(page).locator('[data-node-row="verify"] button').click();
	const verify = group(page, "verify");
	const summary = verify.getByTestId("node-summary");
	await expect(summary).toBeVisible();

	const text = (await verify.innerText()).replaceAll("\n", " ");
	const times = (needle: string) => text.split(needle).length - 1;
	expect(times("demo-checks/ping"), "节点类型").toBe(1);
	expect(times("agent-a"), "Agent").toBe(1);
	expect(times("执行中"), "状态").toBe(1);
	await expect(verify.locator("[data-status]")).toHaveCount(1);
	expect(times("verify"), "节点名").toBe(1);

	await expect(summary).toContainText("版本1.2.0");
	await expect(summary).not.toContainText("尝试");
	await expect(verify.getByRole("combobox", { name: "verify 的尝试" })).toHaveValue("2");
});

test("选中节点时看得出两套范围：图表工具栏写「已选中」、筛选按钮仍是筛选的范围，底部面板写「范围：已选中」；× 取消选中", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const chip = workspace(page).getByTestId("chart-selected-node");
	const filterButton = workspace(page).getByRole("button", { name: /^节点：/ });
	await expect(chip).toHaveCount(0);
	await expect(filterButton).toHaveText("节点：全部节点");
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");

	await timeline(page).locator('[data-node-row="probe"] button').click();
	await expect(chip.getByTestId("chart-selected-hint")).toHaveText("已选中");
	await expect(chip.locator('[data-slot="truncate"]')).toHaveText("probe");
	await expect(chip.getByTestId("chart-selected-hint")).toHaveAttribute(
		"title",
		"底部面板只看这个节点；图表照常按左边的节点筛选显示，这个节点的那一组高亮",
	);
	await expect(chip).toHaveAccessibleDescription(/这个节点的那一组高亮/);
	// 图表区照旧按筛选显示全部节点的图表，筛选按钮不变。
	await expect(filterButton).toHaveText("节点：全部节点");
	await expect(group(page, "fetch")).toBeVisible();
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：已选中 probe");

	await chip.getByRole("button", { name: "取消选中 probe" }).click();
	await expect(chip).toHaveCount(0);
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");
});

test("筛选把选中的节点排除掉：说明写明图表里没有它，底部面板仍是选中的节点", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await timeline(page).locator('[data-node-row="verify"] button').click();
	await group(page, "fetch").getByRole("button", { name: "只看 fetch" }).click();
	await expect(group(page, "verify")).toHaveCount(0);
	const hint = workspace(page).getByTestId("chart-selected-hint");
	await expect(hint).toHaveAttribute(
		"title",
		"底部面板只看这个节点；图表照常按左边的节点筛选显示，现在的筛选结果里没有这个节点的图表",
	);
	await expect(panel(page).getByTestId("bp-scope")).toHaveText(
		"范围：已选中 verify（第 2 次尝试）",
	);
});

test("切回旧的尝试：摘要的起止时间、进度、错误都是那一次的，不混进最新一次的进度", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	agent.progress(tasks.verify as AssignedTask, 3, 10, "第 3 批");
	await agent.sync();
	await openMonitor(page, clock, runId);
	await timeline(page).locator('[data-node-row="verify"] button').click();
	const verify = group(page, "verify");
	const summary = verify.getByTestId("node-summary");
	// 第 2 次（最新，执行中）：有进度，没有错误。
	await expect(summary).toContainText("3/10");
	await expect(summary).toContainText("结束还没结束");
	await expect(summary).not.toContainText("漏拦");

	await verify.getByRole("combobox", { name: "verify 的尝试" }).selectOption("1");
	// 第 1 次（第 6–9 秒，失败）：它自己的起止和错误，没有第 2 次的进度。
	await expect(summary).toContainText("开始08:00:06");
	await expect(summary).toContainText("结束08:00:09");
	await expect(summary).toContainText("AssertionError: 漏拦 3 笔");
	await expect(summary).not.toContainText("3/10");
	await expect(summary).not.toContainText("第 3 批");
});

test("「已选中」后面的节点名放不下时截断，悬停和键盘聚焦都看得到全文", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const LONG = "settlement_reconciliation_with_upstream_ledger_and_retry_budget_check";
	const agent = await connectAgent({
		name: "agent-a",
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	// 要有指标：没有任何节点上报指标时图表区收成一行，没有工具栏。
	await publishPackage(controlPlane, metricPackage());
	const scenario = await createScenario(controlPlane, "长节点名", {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: LONG, kind: "package", package: "demo-checks", node: "ping", inputs: { host: "h" } },
		],
		edges: [{ from: "entry", to: LONG, kind: "chain" }],
		packages: { "demo-checks": "1.2.0" },
	});
	const clock0 = clock.now().getTime();
	const runId = await triggerRun(controlPlane, scenario);
	const task = await agent.nextAssign();
	agent.metrics(task, pingPoints(clock0, 0, 3));
	await agent.sync();
	clock.advance(4000);
	await openMonitor(page, clock, runId);
	await timeline(page).locator(`[data-node-row="${LONG}"] button`).click();

	const name = workspace(page).getByTestId("chart-selected-node").locator('[data-slot="truncate"]');
	await expect(name).toHaveAttribute("data-truncated", "true");
	const tooltip = page.locator('[data-slot="tooltip-content"]');
	await name.hover();
	await expect(tooltip).toHaveText(LONG);
	await page.mouse.move(10, 10);
	await expect(tooltip).toHaveCount(0);
	// 键盘：从筛选按钮按 Tab，下一站就是截断的名字。
	await workspace(page)
		.getByRole("button", { name: /^节点：/ })
		.focus();
	await page.keyboard.press("Tab");
	await expect(name).toBeFocused();
	await expect(tooltip).toHaveText(LONG);
});
