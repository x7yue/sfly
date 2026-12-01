import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	MONITOR_SCENARIO,
	metricPackage,
	openMonitor,
	runningScenario,
	setMonitorSecret,
} from "./monitor-scenario";
import { openOverview } from "./overview-support";
import { createScenario, publishPackage, triggerRun } from "./support";

// 运行监控里链的名称（#808）：只有主链的运行，顶栏不写各链状态；子流程实例在顶栏、概览的链路、时间线都只写子流程的名称，
// 不带「子流程」二字和实例 ID 的片段（一次运行里每个子流程最多一个实例，名称就认得出是哪个）。

const topBarChains = (page: Page) =>
	page.getByRole("banner").getByRole("list", { name: "各链状态" });
const overviewLines = (page: Page) =>
	page.getByRole("list", { name: "各链进度" }).locator(":scope > li");
const timelineChains = (page: Page) =>
	page.getByRole("region", { name: "链路时间线" }).locator("[data-chain-row] > button");
/** 实例 ID 的片段：4 位以上的十六进制串。 */
const ID_FRAGMENT = /\b[0-9a-f]{4,}\b/;

/** 子流程改名为「清洗日志」的监控场景。 */
const NAMED_SUBFLOW = {
	...MONITOR_SCENARIO,
	nodes: MONITOR_SCENARIO.nodes.map((n) => (n.id === "sub" ? { ...n, name: "清洗日志" } : n)),
};

test("有子流程的运行：顶栏、概览的链路、时间线都写「主链」和「清洗日志」，没有实例 ID 的片段", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock, NAMED_SUBFLOW);
	await openOverview(page, clock, runId);

	const badges = topBarChains(page).getByRole("listitem");
	await expect(badges).toHaveCount(2);
	await expect(badges.first()).toContainText("主链");
	await expect(badges.nth(1)).toContainText("清洗日志");
	await expect(badges.nth(1).locator("[title]")).toHaveAttribute("title", "清洗日志 · 运行中");
	await expect(topBarChains(page)).not.toContainText(ID_FRAGMENT);

	const lines = overviewLines(page).locator("> span:first-child");
	await expect(lines).toHaveText(["主链", "清洗日志"]);

	await openMonitor(page, clock, runId);
	const rows = timelineChains(page).locator("b");
	await expect(rows).toHaveText(["主链", "清洗日志"]);
	await expect(page.getByRole("region", { name: "链路时间线" })).not.toContainText(ID_FRAGMENT);
});

test("只有主链的运行：顶栏不写各链状态（运行状态旁边已经写着），链路和时间线里仍有「主链」一行", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		slots: 1,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane, metricPackage());
	await setMonitorSecret(controlPlane);
	const keep = new Set(["entry", "fetch"]);
	const scenarioId = await createScenario(controlPlane, "只有主链", {
		...MONITOR_SCENARIO,
		nodes: MONITOR_SCENARIO.nodes.filter((n) => keep.has(n.id)),
		edges: [{ from: "entry", to: "fetch", kind: "chain" }],
	});
	const runId = await triggerRun(controlPlane, scenarioId);
	await agent.nextAssign();

	await openOverview(page, clock, runId);
	await expect(page.getByRole("banner").getByTestId("run-status")).toContainText("运行中");
	await expect(topBarChains(page)).toHaveCount(0);
	await expect(overviewLines(page).locator("> span:first-child")).toHaveText(["主链"]);

	await openMonitor(page, clock, runId);
	await expect(timelineChains(page).locator("b")).toHaveText(["主链"]);
	await expect(topBarChains(page)).toHaveCount(0);
});
