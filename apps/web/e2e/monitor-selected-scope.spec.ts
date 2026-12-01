import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";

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
	await expect(chip).toHaveText("已选中probe");
	await expect(chip).toHaveAttribute("title", /底部面板只看这个节点/);
	// 图表区照旧按筛选显示全部节点的图表，筛选按钮不变。
	await expect(filterButton).toHaveText("节点：全部节点");
	await expect(group(page, "fetch")).toBeVisible();
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：已选中 probe");

	await chip.getByRole("button", { name: "取消选中 probe" }).click();
	await expect(chip).toHaveCount(0);
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");
});
