import { openCanvasRun } from "./canvas-focus-support";
import { inspector, nodeCard } from "./editor-support";
import { expect, test } from "./fixtures";
import { setFocusItems } from "./focus-support";
import { metricPackage, unixAt } from "./monitor-scenario";
import { focusChart, openOverview } from "./overview-support";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";

// Agent 的时间换算有偏差，点换算成控制面时间以后都落在来源节点这次尝试的时段之外（#845）：概览的关注项图表和画布检查器里的
// 图表不写「还没有数据」，写明可能有偏差和点在哪（和运行监控详情的图表同一个判断，见 monitor-clock-offset.spec.ts）。

const ONE_NODE = () => scenarioUsing("agent-a");

/** 只上报换算以后在 30 分钟之后的点：比「现在」还晚，不在尝试的时段里。 */
const outsidePoints = [
	["level", 1800, 3],
	["level", 1810, 4],
] as const;

/** 钟点按浏览器的时区写，和跑测试的进程不一定一样。 */
const clockText = (page: Parameters<typeof openOverview>[0], from: number, to: number) =>
	page.evaluate((ts) => ts.map((t) => new Date(t).toTimeString().slice(0, 8)), [from, to]);

const PREFIX = "这台 Agent 的时间换算可能有偏差：数据桶范围 ";

test("概览的关注项图表：点都在来源节点这次尝试的时段之外时，写明可能有偏差和点所在的时间范围（#845）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane, metricPackage());
	const scenarioId = await createScenario(controlPlane, "巡检", ONE_NODE());
	await setFocusItems(controlPlane, scenarioId, [
		{ node_id: "ping", chart: "level", title: "探活 level" },
	]);
	const clock0 = clock.now().getTime();
	const runId = await triggerRun(controlPlane, scenarioId);
	const ping = await agent.nextAssign();
	clock.advance(5000);
	agent.metrics(
		ping,
		outsidePoints.map(([name, s, value]) => [name, unixAt(clock0, s), value]),
	);
	await agent.sync();
	await openOverview(page, clock, runId);

	const card = focusChart(page, "探活 level");
	const start = Math.floor(clock0 / 1000) * 1000 + 1_800_000;
	// 范围是数据桶的：第一个桶的开始到最后一个桶（1 秒宽）的结束。
	const [startText, endText] = await clockText(page, start, start + 11_000);
	await expect(card.locator("[data-clock-offset]")).toHaveText(
		`${PREFIX}${startText} – ${endText}（控制面时间）`,
	);
	await expect(card).not.toContainText("还没有数据");
});

test("画布检查器的图表：点都在节点这次尝试的时段之外时，写明可能有偏差和点所在的时间范围（#845）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane, metricPackage());
	const scenarioId = await createScenario(controlPlane, "巡检", ONE_NODE());
	const clock0 = clock.now().getTime();
	const runId = await triggerRun(controlPlane, scenarioId);
	const ping = await agent.nextAssign();
	clock.advance(5000);
	agent.metrics(
		ping,
		outsidePoints.map(([name, s, value]) => [name, unixAt(clock0, s), value]),
	);
	await agent.sync();
	await openCanvasRun(page, clock, { scenarioId, runId });

	await nodeCard(page, "ping").click();
	const level = inspector(page).getByRole("article", { name: "level", exact: true });
	const start = Math.floor(clock0 / 1000) * 1000 + 1_800_000;
	const [startText, endText] = await clockText(page, start, start + 11_000);
	await expect(level.locator("[data-clock-offset]")).toHaveText(
		`${PREFIX}${startText} – ${endText}（控制面时间）`,
	);
	await expect(level).not.toContainText("还没有数据");
});
