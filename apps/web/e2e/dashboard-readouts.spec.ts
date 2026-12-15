// 控制台运行块的读数区：主指标与关注项的格数、排序、溢出，读数读取失败，标题旁的入口。

import type { Locator, Page } from "@playwright/test";
import { type E2eFixtures, expect, test } from "./fixtures";
import { metricPackage } from "./monitor-scenario";
import { readouts } from "./overview-support";
import { createScenario, failApi, publishPackage, triggerRun } from "./support";
import { focusWallRun, manyRuns, seedWall } from "./wall-support";

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 一个运行块（区域名称是场景名）。 */
const block = (page: Page, scenario: string) =>
	region(page, "正在运行").getByRole("region", { name: scenario, exact: true });

/** entry → s1、s2 两个异步任务节点 → probe；s1、s2 各分出一条子流程（va、vb）。三个 ping 同时执行中。 */
const threeBranches = (agent: string) => {
	const ping = (id: string) => ({
		id,
		kind: "package",
		package: "demo-checks",
		node: "ping",
		inputs: { host: id },
	});
	const chain = (from: string, to: string) => ({ from, to, kind: "chain" });
	return {
		default_agent: agent,
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: "s1", kind: "async", params: {} },
			{ id: "s2", kind: "async", params: {} },
			ping("probe"),
			{ id: "sub-a", kind: "subflow_entry", name: "甲" },
			ping("va"),
			{ id: "sub-b", kind: "subflow_entry", name: "乙" },
			ping("vb"),
		],
		edges: [
			chain("entry", "s1"),
			chain("s1", "s2"),
			chain("s2", "probe"),
			chain("sub-a", "va"),
			chain("sub-b", "vb"),
			{ from: "s1", to: "sub-a", kind: "dispatch" },
			{ from: "s2", to: "sub-b", kind: "dispatch" },
		],
		packages: { "demo-checks": "1.2.0" },
	};
};

const FOCUS_AGENT = {
	name: "agent-a",
	slots: 4,
	installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
};

/** 运行块的读数区（场景设了关注项）。 */
const focusRegion = (run: Locator) => run.getByRole("region", { name: "关注项", exact: true });

const readoutList = (run: Locator) => focusRegion(run).getByRole("list", { name: "关注项读数" });

/** 一格一格的读数（链接），按排列的顺序，不含最后一格「还有 N 个关注项」。 */
const readings = (run: Locator) =>
	readoutList(run).getByRole("link").filter({ hasNotText: "打开概览" });

/** 最后一格：「还有 N 个关注项 · 打开概览」。 */
const moreLink = (run: Locator, count: number) =>
	readoutList(run).getByRole("link", { name: `还有 ${count} 个关注项 · 打开概览`, exact: true });

/** 连上 agent-a，跑出 {@link focusWallRun} 的状态（场景「撮合浸泡」）。 */
async function focusRun(
	{
		controlPlane,
		connectAgent,
		clock,
	}: Pick<E2eFixtures, "controlPlane" | "connectAgent" | "clock">,
	options: Parameters<typeof focusWallRun>[3] & { slots?: number } = {},
) {
	const agent = await connectAgent({ ...FOCUS_AGENT, slots: options.slots ?? FOCUS_AGENT.slots });
	return { agent, ...(await focusWallRun(controlPlane, agent, clock, options)) };
}

test("运行块的主指标：场景没设关注项时，读数区是执行中节点的主指标，点一格进入概览并定位到那个节点", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { running } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const readout = block(page, "撮合压测").getByRole("region", { name: "执行中节点的主指标" });
	const cells = readout.getByRole("list", { name: "关注项读数" }).getByRole("link");
	await expect(cells).toHaveCount(1);
	await expect(cells.first()).toContainText("probe");
	await expect(cells.first()).toContainText("level");
	// 只有排队中节点的运行没有执行中的节点：标题行和「设置关注项」都在，写明原因。
	const waiting = block(page, "夜间巡检").getByRole("region", { name: "执行中节点的主指标" });
	await expect(waiting).toContainText("没有执行中的节点。");
	await expect(waiting.getByRole("link", { name: "设置关注项" })).toBeVisible();

	await cells.first().click();
	await expect(page).toHaveURL(new RegExp(`/runs/${running}\\?view=overview&node=probe$`));
	await expect(readouts(page).locator('[aria-current="location"]')).toContainText("level");
});

test("运行块的主指标：和关注项一样排，3 个以上运行时只放前两项，其余写「还有 N 个主指标 · 打开概览」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ ...FOCUS_AGENT, slots: 8 });
	await publishPackage(controlPlane, metricPackage());
	const scenario = await createScenario(controlPlane, "三路探活", threeBranches("agent-a"));
	const run = await triggerRun(controlPlane, scenario);
	for (let i = 0; i < 3; i++) await agent.nextAssign();
	await manyRuns(controlPlane, agent, clock, 2);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/p/default");
	const list = block(page, "三路探活")
		.getByRole("region", { name: "执行中节点的主指标" })
		.getByRole("list", { name: "关注项读数" });
	await expect(list.getByRole("link").filter({ hasNotText: "打开概览" })).toHaveCount(2);
	const more = list.getByRole("link", { name: "还有 1 个主指标 · 打开概览", exact: true });
	await expect(more).toBeVisible();
	await more.click();
	await expect(page).toHaveURL(new RegExp(`/runs/${run}\\?view=overview$`));
});

test("运行块的读数读取失败：保留标题行，写「无法加载关注项」，和 Agent 页的槽位格一样", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await seedWall({ page, controlPlane, connectAgent, clock });
	await failApi(page, "/runs/*/focus**");
	await page.goto("/p/default");
	const readout = block(page, "撮合压测").getByRole("region", { name: "关注项", exact: true });
	await expect(readout).toContainText("无法加载关注项");
	// 不知道场景设没设关注项：入口只写去哪个页面。
	await expect(readout.getByRole("link", { name: "打开场景设置的「关注项」页" })).toBeVisible();
});

test("运行块的关注项读数：1440 下放 4 格，有异常的排在最前并写明原因，其余写「还有 3 个关注项 · 打开概览」，标题旁写「2 项需要注意」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await focusRun({ controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const run = block(page, "撮合浸泡");
	await expect(readings(run)).toHaveCount(4);
	await expect(focusRegion(run)).toContainText("2 项需要注意");
	await expect(moreLink(run, 3)).toBeVisible();
	// 控制面把有异常的排在前面：fetch2 的延迟、吞吐（没有新数据，写原因，不写来源），之后是作者的顺序里 fetch 的延迟、请求数（写来源和最终值）。
	await expect(readings(run)).toHaveText([
		/^延迟.*已 \d+s 无新数据$/,
		/^吞吐.*已 \d+s 无新数据$/,
		/^延迟.*fetch · 最终值$/,
		/^请求数.*fetch · 最终值$/,
	]);
	await expect(readings(run).first()).toHaveAccessibleName(
		/来自 fetch2（执行中），需要注意：已 \d+s 无新数据/,
	);
});

test("运行块的关注项读数：按运行块的宽度算，1280 下放 3 格，其余写「还有 4 个关注项 · 打开概览」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await focusRun({ controlPlane, connectAgent, clock });
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/p/default");
	const run = block(page, "撮合浸泡");
	await expect(readings(run)).toHaveCount(3);
	await expect(focusRegion(run)).toContainText("2 项需要注意");
	await expect(moreLink(run, 4)).toBeVisible();
	await expect(readings(run).nth(2)).toContainText("最终值");

	// 窗口变宽时跟着变：格数看运行块的宽度，不是进页面时的那一次。
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(readings(run)).toHaveCount(4);
	await expect(moreLink(run, 3)).toBeVisible();
});

test("运行块的关注项读数：有异常的总在可见的格子里，比格数多时全部显示", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	// fetch2 的四张图表都有异常（没有新数据），再加 ping 的 level：5 项里 4 项有异常，1280 下只有 3 格。
	await focusRun(
		{ controlPlane, connectAgent, clock },
		{
			items: [
				{ node_id: "ping", chart: "level" },
				{ node_id: "fetch2", chart: "延迟" },
				{ node_id: "fetch2", chart: "吞吐" },
				{ node_id: "fetch2", chart: "请求数" },
				{ node_id: "fetch2", chart: "errors" },
			],
		},
	);
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/p/default");
	const run = block(page, "撮合浸泡");
	await expect(focusRegion(run)).toContainText("4 项需要注意");
	await expect(readings(run)).toHaveCount(4);
	for (const reading of await readings(run).all()) await expect(reading).toContainText("无新数据");
	await expect(moreLink(run, 1)).toBeVisible();
});

test("运行块的关注项读数：3 个以上运行时每块只放有异常的和前两项", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { agent } = await focusRun({ controlPlane, connectAgent, clock }, { slots: 8 });
	await manyRuns(controlPlane, agent, clock, 2);
	await page.goto("/p/default");
	const run = block(page, "撮合浸泡");
	// 两项有异常，正好两格；其余 5 项不再按宽度补格。
	await expect(readings(run)).toHaveCount(2);
	await expect(focusRegion(run)).toContainText("2 项需要注意");
	await expect(moreLink(run, 5)).toBeVisible();
	for (const reading of await readings(run).all()) await expect(reading).toContainText("无新数据");
});

test("运行块的关注项读数：点一格进入运行监控概览并定位到那个节点；「还有 N 个关注项」进入概览", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await focusRun({ controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const run = block(page, "撮合浸泡");
	await readings(run).nth(2).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}\\?.*view=overview`));
	await expect(page).toHaveURL(/node=fetch(&|$)/);
	// 概览里属于 fetch 的三项关注项（数值「errors」，图表「延迟」「请求数」）标出位置，fetch2 的没有。
	await expect(page.getByRole("heading", { name: "链路", level: 2 })).toBeVisible();
	const located = page.locator('[aria-current="location"]');
	await expect(located).toHaveCount(3);
	await expect(located.filter({ hasText: "fetch2" })).toHaveCount(0);

	await page.goBack();
	await moreLink(block(page, "撮合浸泡"), 3).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}\\?view=overview$`));
	await expect(page.locator('[aria-current="location"]')).toHaveCount(0);
});

test("运行块的读数区标题旁的入口：设了关注项是「调整关注项」，进入场景设置的关注项页", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId } = await focusRun({ controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const link = focusRegion(block(page, "撮合浸泡")).getByRole("link", { name: "调整关注项" });
	await expect(link).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${scenarioId}?settings=focus`,
	);
	await link.click();
	await expect(page).toHaveURL(new RegExp(`/orchestrations/${scenarioId}\\?settings=focus`));
});

test("运行块的主指标：场景没设关注项时，标题旁写明并给出「设置关注项」的入口", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { stress } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const primary = block(page, "撮合压测").getByRole("region", { name: "执行中节点的主指标" });
	await expect(primary).toContainText("场景没有设置关注项");
	await expect(primary.getByRole("link", { name: "设置关注项" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${stress}?settings=focus`,
	);
});
