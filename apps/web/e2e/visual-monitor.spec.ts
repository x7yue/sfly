// 视觉回归：运行监控页。基线在 e2e/__screenshots__/visual-monitor.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import type { Locator, Page } from "@playwright/test";
import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { actionsScenario, actionTable } from "./actions-support";
import { setAgentDisabled } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { failedRun, openFailedOverview } from "./monitor-failure-scenario";
import { queuedOffline, queuedSlotsFull } from "./monitor-queue-scenario";
import {
	connPoint,
	labeledRun,
	largeScenario,
	openMonitor,
	runningScenario,
	unixAt,
} from "./monitor-scenario";
import { attention, attentionRun, openOverview, overviewRun, readouts } from "./overview-support";
import { driveToRetry, FIRST, namedScenario } from "./run-display-name-scenario";
import { stoppingRun } from "./stop-subflow-scenario";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";
import { settleDialog } from "./visual-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

async function chartsLoaded(page: Page) {
	const ws = page.getByRole("region", { name: "图表工作区" });
	await expect(ws.locator("[data-group]").first()).toBeVisible();
	await expect(ws.getByText("加载中")).toHaveCount(0);
}

/**
 * 这个元素是不是被滚动区裁掉了（整个在某个祖先的可视范围之外）：遮罩画在元素原来的位置，不管它有没有被裁掉，
 * 滚出可视范围的元素的遮罩会盖住别的东西（时间线里滚出去的子流程行，遮罩落在图表工具栏上），所以只遮看得见的。
 */

const clippedOut = (el: Element): boolean => {
	const r = el.getBoundingClientRect();
	if (r.width === 0 || r.height === 0) return true;
	for (let p = el.parentElement; p; p = p.parentElement) {
		const style = getComputedStyle(p);
		if (style.overflowX === "visible" && style.overflowY === "visible") continue;
		const q = p.getBoundingClientRect();
		if (r.bottom <= q.top || r.top >= q.bottom || r.right <= q.left || r.left >= q.right)
			return true;
	}
	return false;
};

/** 定位到的元素里没有被裁掉的那几个（逐个判断，用在 `mask` 上）。 */

async function shown(locator: Locator): Promise<Locator[]> {
	const result: Locator[] = [];
	for (const item of await locator.all()) {
		if (!(await item.evaluate(clippedOut))) result.push(item);
	}
	return result;
}

/** 失败的节点出错之前写的一行 WARN（概览的「其他警告与错误」里留下的那一行）。 */

const WARN_LINE = "重试间隔偏长，已放宽到 5s";

/** 运行 ID 是随机的：截图时遮住显示运行编号与子流程实例编号的地方（只遮看得见的，见 {@link clippedOut}）。 */

const runIds = async (page: Page): Promise<Locator[]> =>
	(
		await Promise.all(
			[
				// 弹窗打开时页面其余部分对辅助技术隐藏，这里用 CSS 选择器而不是 role。
				page.locator('button[aria-label^="切换运行"]'),
				page.getByRole("dialog").getByRole("heading"),
				page.getByRole("dialog").locator("label .font-mono"),
			].map(shown),
		)
	).flat();

test("运行监控：运行中（时间线、选中节点的日志）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId, "fetch");
	await expect(page.getByRole("log", { name: "日志" })).toContainText("batch committed");
	await chartsLoaded(page);
	await page.mouse.move(700, 870); // 不停在时间线上，避免截到悬停竖线
	await expect(page).toHaveScreenshot("monitor-running.png", { mask: await runIds(page) });
});

test("运行监控：失败的运行（尝试页签）", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await agent.succeed(tasks.probe as AssignedTask);
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 仍然漏拦");
	const cleanup = await agent.nextAssign();
	clock.advance(1000);
	await agent.succeed(cleanup);
	await openMonitor(page, clock, runId);
	await page.getByRole("region", { name: "底部面板" }).getByRole("tab", { name: "尝试" }).click();
	await expect(page.getByRole("article", { name: "verify 第 2 次尝试" })).toBeVisible();
	await chartsLoaded(page);
	await page.mouse.move(700, 870);
	await expect(page).toHaveScreenshot("monitor-failed.png", { mask: await runIds(page) });
});

test("运行监控：详情的「动作」页签（正在做的按层级缩进、最近 20 个）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await actionsScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId, "verify", "actions");
	await expect(actionTable(page).locator('tr[data-action-id="1204"]')).toBeVisible();
	await expect(actionTable(page).locator('tbody[data-group="recent"]')).toBeVisible();
	await chartsLoaded(page);
	await page.mouse.move(700, 870);
	await expect(page).toHaveScreenshot("monitor-actions.png", { mask: await runIds(page) });
});

test("运行监控：概览（关注项的读数和图表，没有异常）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await overviewRun(controlPlane, connectAgent, clock);
	await openOverview(page, clock, runId);
	await expect(readouts(page).getByRole("button")).toHaveCount(2);
	await expect(page.locator('[data-focus-chart] svg[role="img"]')).toHaveCount(3);
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-overview.png", {
		mask: await runIds(page),
	});
});

test("运行监控：成功的运行的概览，没有其他警告与错误时链路下面只有一行小字（#811）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-linux" });
	await publishPackage(controlPlane);
	const runId = await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("agent-linux")),
	);
	await agent.succeed(await agent.nextAssign());
	await openOverview(page, clock, runId);
	await expect(page.getByTestId("no-other-warnings")).toBeVisible();
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-overview-success-quiet.png", {
		mask: [...(await runIds(page)), page.locator("[data-chain-id]")],
	});
});

test("运行监控：概览（有异常：「需要注意」里没有新数据的关注项和打了 WARN 的节点、没有新数据的图表）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await attentionRun(controlPlane, connectAgent, clock);
	await openOverview(page, clock, runId);
	await expect(attention(page).getByRole("listitem")).toHaveCount(2);
	await expect(page.locator('[data-focus-chart] svg[role="img"]')).toHaveCount(4);
	await expect(page.locator("[data-stale-gap]")).toHaveCount(1);
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-overview-attention.png", {
		mask: await runIds(page),
	});
});

// 失败的运行（#458）：概览首屏最上面是失败区域；链路卡片的站名用上整行的宽度，被跳过的节点单独计数；
// 顶栏里预设名和耗时不被挤掉；时间线的名称列显示名称优先。两个视口都截图。

for (const viewport of [
	{ width: 1440, height: 900 },
	{ width: 1280, height: 800 },
] as const) {
	test(`运行监控：概览（失败的运行：首屏最上面是失败区域）${viewport.width}×${viewport.height}`, async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		// 失败的节点在出错之前写了一行 WARN：「其他警告与错误」里只剩它（失败区域写了的 ERROR 和出错位置不再列一遍），
		// 基线里看得到节点名一列。
		const { runId } = await failedRun(controlPlane, connectAgent, clock, {
			cleanupDone: true,
			warn: WARN_LINE,
		});
		await page.setViewportSize(viewport);
		await openFailedOverview(page, clock, runId);
		await expect(page.getByTestId("failure-area")).toBeVisible();
		await expect(
			page.getByRole("region", { name: "其他警告与错误" }).getByRole("button"),
		).toHaveCount(1);
		// 运行已经结束：读数不再刷新，顶栏不写「数据更新于」；失败区域已经写着失败，顶栏也不重复摘要。
		await expect(page.getByTestId("focus-freshness")).toHaveCount(0);
		await expect(page.getByRole("banner").getByTestId("run-failure")).toHaveCount(0);
		await page.mouse.move(20, viewport.height - 20);
		await expect(page).toHaveScreenshot(`monitor-overview-failed-${viewport.width}.png`, {
			mask: await runIds(page),
		});
	});

	test(`运行监控：概览（运行还在进行、已有节点失败）${viewport.width}×${viewport.height}`, async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const { runId } = await failedRun(controlPlane, connectAgent, clock, {
			cleanupDone: false,
			warn: WARN_LINE,
		});
		await page.setViewportSize(viewport);
		await openFailedOverview(page, clock, runId);
		await expect(page.getByTestId("failure-area")).toBeVisible();
		await expect(page.getByTestId("focus-freshness")).toBeVisible();
		await expect(
			page.getByRole("region", { name: "其他警告与错误" }).getByRole("button"),
		).toHaveCount(1);
		await page.mouse.move(20, viewport.height - 20);
		await expect(page).toHaveScreenshot(`monitor-overview-failed-running-${viewport.width}.png`, {
			mask: await runIds(page),
		});
	});

	test(`运行监控：详情的时间线名称列（显示名称优先，节点 ID 让位）${viewport.width}×${viewport.height}`, async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const { runId } = await failedRun(controlPlane, connectAgent, clock);
		await page.setViewportSize(viewport);
		await openMonitor(page, clock, runId);
		await expect(page.getByRole("region", { name: "图表工作区" })).toBeVisible();
		await page.mouse.move(20, viewport.height - 20);
		await expect(page).toHaveScreenshot(`monitor-failure-timeline-${viewport.width}.png`, {
			mask: await runIds(page),
		});
	});
}

// 排队中的节点写明在等谁（#457）：Agent 不在线、槽位占满；详情的尝试卡片写同样的话。

for (const viewport of [
	{ width: 1440, height: 900 },
	{ width: 1280, height: 800 },
] as const) {
	test(`运行监控：概览（节点在排队，等的 Agent 不在线）${viewport.width}×${viewport.height}`, async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const { runId } = await queuedOffline(controlPlane, connectAgent, clock);
		await page.setViewportSize(viewport);
		await openFailedOverview(page, clock, runId);
		await expect(page.getByTestId("waiting-nodes")).toBeVisible();
		await page.mouse.move(20, viewport.height - 20);
		await expect(page).toHaveScreenshot(`monitor-overview-queued-offline-${viewport.width}.png`, {
			mask: await runIds(page),
		});
	});
}

test("运行监控：概览（节点在排队，等的 Agent 被管理员停用，写「已停用」）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await queuedOffline(controlPlane, connectAgent, clock);
	await setAgentDisabled(controlPlane, "agent-a", true);
	clock.advance(125_000);
	await openFailedOverview(page, clock, runId);
	await expect(page.getByTestId("queue-wait").first()).toHaveAttribute("data-state", "disabled");
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-overview-queued-disabled.png", {
		mask: await runIds(page),
	});
});

test("运行监控：概览（节点在排队，Agent 在线但槽位占满，写明占着槽位的任务）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await queuedSlotsFull(controlPlane, connectAgent, clock);
	await openFailedOverview(page, clock, runId);
	await expect(page.getByTestId("queue-wait-holders").first()).toBeVisible();
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-overview-queued-slots.png", {
		// 占着槽位的任务写着运行编号（随机的）：和别处的运行编号一样遮住。
		mask: [...(await runIds(page)), page.getByTestId("queue-wait-holders").getByRole("link")],
	});
});

test("运行监控：详情（选中排队中的节点，尝试卡片写明在等谁）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await queuedOffline(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId, "a", "attempts");
	await expect(page.getByRole("article", { name: "准备环境（a） 第 1 次尝试" })).toBeVisible();
	await expect(page.getByRole("region", { name: "图表工作区" })).toBeVisible();
	await page.mouse.move(20, 880);
	await expect(page).toHaveScreenshot("monitor-queued-attempt.png", { mask: await runIds(page) });
});

test("运行监控：图表工作区（小型运行，全部展开，悬停联动）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const ws = page.getByRole("region", { name: "图表工作区" });
	await ws.getByRole("button", { name: "全部展开" }).click();
	await expect(ws.getByRole("figure")).toHaveCount(12);
	await chartsLoaded(page);
	const plot = ws
		.getByRole("region", { name: "probe 的图表" })
		.getByRole("figure", { name: "level", exact: true })
		.locator("svg[data-plot]");
	await plot.scrollIntoViewIfNeeded();
	const box = await plot.boundingBox();
	if (!box) throw new Error("没有绘图区");
	await page.mouse.move(box.x + box.width * (4.5 / 8), box.y + box.height / 2);
	await expect(page.locator("[data-hover-reading]").first()).toBeVisible();
	await expect(page).toHaveScreenshot("monitor-charts.png", { mask: await runIds(page) });
});

test("运行监控：多序列图表（超过 10 个序列时置灰的图例、悬停提示）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { agent, task, runId, clock0 } = await labeledRun(
		{ controlPlane, connectAgent, clock },
		[
			{ name: "tps", unit: "req/s", kind: "gauge" },
			{ name: "conn_tps", unit: "req/s", kind: "gauge", labels: ["host"] },
		],
		[
			{ title: "各连接", type: "line", metrics: ["conn_tps"] },
			{ title: "合计与各连接", type: "area", metrics: ["tps", "conn_tps"] },
		],
	);
	// 14 个连接、第 1–8 秒，各自围绕不同的水平起伏。
	const hosts = Array.from({ length: 14 }, (_, i) => `10.0.0.${i + 1}`);
	const level = (i: number, s: number) => 10 + i * 6 + ((i * 7 + s * 5) % 11);
	agent.metrics(
		task,
		[1, 2, 3, 4, 5, 6, 7, 8].flatMap((s) => [
			...hosts.map((h, i) => connPoint(clock0, { host: h }, s, level(i, s))),
			["tps", unixAt(clock0, s), 200 + s * 4] as [string, number, number],
		]),
	);
	await agent.sync();
	clock.advance(9000);
	await openMonitor(page, clock, runId, "ping");
	await chartsLoaded(page);
	// ping 没有日志：底部面板自动收起，图表区高一些。
	await expect(
		page.getByRole("region", { name: "底部面板" }).getByRole("button", { name: "展开" }),
	).toBeVisible();
	const plot = page
		.getByRole("region", { name: "ping 的图表" })
		.getByRole("figure", { name: "各连接", exact: true })
		.locator("svg[data-plot]");
	const box = await plot.boundingBox();
	if (!box) throw new Error("没有绘图区");
	await page.mouse.move(box.x + box.width * (6.5 / 9), box.y + box.height / 2);
	await expect(page.locator("[data-hover-values]")).toBeVisible();
	await expect(page).toHaveScreenshot("monitor-charts-series.png", { mask: await runIds(page) });
});

test("运行监控：图表工作区（大型运行，定位到失败的组）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	test.setTimeout(90_000);
	const { runId } = await largeScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const failed = page.getByRole("region", { name: "s08 的图表" });
	await expect(failed.getByTestId("node-summary")).toBeVisible();
	await chartsLoaded(page);
	await expect(failed.getByRole("figure", { name: "level", exact: true })).toContainText("8");
	await page.mouse.move(700, 870);
	await expect(page).toHaveScreenshot("monitor-charts-large.png", { mask: await runIds(page) });
});

test("运行监控：取消确认弹窗", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await chartsLoaded(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.getByRole("banner").getByRole("button", { name: "取消运行" }).click();
	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	await expect(dialog).toBeVisible();
	await settleDialog(dialog);
	await expect(page).toHaveScreenshot("monitor-cancel.png", { mask: await runIds(page) });
});

test("命令面板：运行监控页的「当前页面」", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await agent.succeed(tasks.probe as AssignedTask);
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 仍然漏拦");
	const cleanup = await agent.nextAssign();
	clock.advance(1000);
	await agent.succeed(cleanup);
	await openMonitor(page, clock, runId);
	await chartsLoaded(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette.getByRole("group", { name: "当前页面" })).toBeVisible();
	await expect(palette.getByRole("group", { name: "运行", exact: true })).toBeVisible();
	await settleDialog(palette);
	await expect(page).toHaveScreenshot("command-palette-monitor.png", {
		mask: [
			...(await runIds(page)),
			palette.getByRole("group", { name: "运行", exact: true }).locator(".font-mono"),
		],
	});
});

test("运行监控：子流程被停止（停止子流程节点的尝试）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, finish } = await stoppingRun(controlPlane, connectAgent, clock);
	await finish();
	await openMonitor(page, clock, runId, "stop");
	await page.getByRole("region", { name: "底部面板" }).getByRole("tab", { name: "尝试" }).click();
	await expect(page.getByRole("article", { name: "stop 第 1 次尝试" })).toBeVisible();
	await expect(page.getByRole("banner").getByTestId("run-status")).toHaveText("成功");
	await page.mouse.move(700, 870);
	await expect(page).toHaveScreenshot("monitor-stopped.png", { mask: await runIds(page) });
});

test("运行监控：显示名称与备注图标（名称放不下时截断显示名称，节点 ID 完整）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { agent, scenarioId } = await namedScenario(controlPlane, connectAgent, {
		...FIRST,
		verify: "核对结果：对比订单库与支付流水的差异，超过阈值时报警",
	});
	const runId = await triggerRun(controlPlane, scenarioId);
	await driveToRetry(agent, clock, await agent.nextAssign());
	await openMonitor(page, clock, runId, "verify", "attempts");
	await expect(page.getByRole("article", { name: /第 2 次尝试$/ })).toBeVisible();
	await chartsLoaded(page);
	await page.mouse.move(700, 870);
	await expect(page).toHaveScreenshot("monitor-display-names.png", { mask: await runIds(page) });
});
