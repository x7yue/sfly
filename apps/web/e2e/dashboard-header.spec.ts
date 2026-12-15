// 控制台的页头与计数：控制面时间、此刻与最近 24 小时的计数、运行场景入口、此刻没有运行、实时更新、加载失败、失败色与脉冲。

import type { Page } from "@playwright/test";
import type { FakeAgent } from "../../server/test/support/fake-agent.js";
import { type E2eFixtures, expect, test } from "./fixtures";
import {
	createScenario,
	failApi,
	holdApi,
	publishPackage,
	scenarioUsing,
	triggerRun,
} from "./support";
import { seedWall } from "./wall-support";

const header = (page: Page) =>
	page.getByRole("heading", { name: "控制台", level: 1, exact: true }).locator("..");

const counts = (page: Page) => page.getByRole("list", { name: "运行计数" });

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 一个运行块（区域名称是场景名）。 */
const block = (page: Page, scenario: string) =>
	region(page, "正在运行").getByRole("region", { name: scenario, exact: true });

/** 最近结束里的一行（失败的行里还有关注项读数的列表项，不算）。 */
const ended = (page: Page) => region(page, "最近结束").locator("li[data-run-status]");

/** 环境里出现过一个运行：触发场景，让 Agent 成功完成它。 */
async function runOnce(
	controlPlane: E2eFixtures["controlPlane"],
	agent: FakeAgent,
	name = "巡检",
): Promise<string> {
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, name, scenarioUsing(agent.name));
	await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	return scenario;
}

test("页头一行：控制面时间、此刻与最近 24 小时的计数、运行场景；没有统计卡、趋势和最近发布的节点包", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");

	const head = header(page);
	await expect(head).toContainText("控制面时间 09:05:34");
	await expect(counts(page).getByRole("listitem")).toHaveText([
		"运行中 2",
		"执行中任务 1",
		"排队 1",
		"最近 24 小时 成功 1 · 失败 1 · 取消 0",
	]);
	await expect(head.getByRole("button", { name: "运行场景" })).toBeVisible();
	await expect(head.getByRole("link", { name: "场景编排" })).toHaveCount(0);
	await expect(page.getByRole("region", { name: "运行统计" })).toHaveCount(0);
	await expect(region(page, "运行趋势")).toHaveCount(0);
	await expect(region(page, "最近发布的节点包")).toHaveCount(0);

	// 计数与页头排在同一行。
	const [title, summary, button] = await Promise.all([
		page.getByRole("heading", { name: "控制台", level: 1 }).boundingBox(),
		counts(page).boundingBox(),
		head.getByRole("button", { name: "运行场景" }).boundingBox(),
	]);
	const middle = (b: typeof title) => (b ? b.y + b.height / 2 : Number.NaN);
	expect(Math.abs(middle(summary) - middle(title))).toBeLessThan(4);
	expect(Math.abs(middle(button) - middle(title))).toBeLessThan(4);
});

test("「运行场景」打开命令面板，只列出运行场景一组，选一个场景打开它的运行抽屉", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await runOnce(controlPlane, await connectAgent({ name: "agent-a" }));
	await page.goto("/p/default");
	await header(page).getByRole("button", { name: "运行场景" }).click();

	const palette = page.getByRole("dialog", { name: "命令面板" });
	await expect(palette.getByRole("group", { name: "运行场景" })).toBeVisible();
	await expect(palette.getByRole("group")).toHaveCount(1);
	await palette.getByRole("option", { name: "运行「巡检」" }).click();
	await expect(page.getByRole("dialog", { name: /运行/ })).toBeVisible();
});

test("此刻没有运行：左栏顶部写一行「此刻没有运行」，下面是最近结束，没有白色按钮", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await runOnce(controlPlane, await connectAgent({ name: "agent-a" }));
	await page.goto("/p/default");
	const now = region(page, "正在运行");
	await expect(now).toHaveText("正在运行此刻没有运行");
	await expect(ended(page)).toHaveCount(1);
	const [left, endedPanel] = await Promise.all([
		now.boundingBox(),
		region(page, "最近结束").boundingBox(),
	]);
	expect((endedPanel?.y ?? 0) - ((left?.y ?? 0) + (left?.height ?? 0))).toBeLessThan(20);
	await expect(page.locator('main [data-variant="primary"], main a.bg-primary')).toHaveCount(0);
});

test("实时更新：运行结束后从正在运行移到最近结束，计数里计入成功", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-a"));
	await triggerRun(controlPlane, scenario);
	const task = await agent.nextAssign();

	await page.goto("/p/default");
	await expect(block(page, "巡检")).toBeVisible();
	await expect(counts(page)).toContainText("运行中 1");

	await agent.succeed(task);
	await expect(block(page, "巡检")).toHaveCount(0);
	await expect(region(page, "正在运行")).toContainText("此刻没有运行");
	await expect(ended(page)).toHaveCount(1);
	await expect(ended(page).first()).toContainText("巡检");
	await expect(counts(page)).toContainText("成功 1");
});

test("加载中显示骨架，加载失败显示错误详情，重试后恢复", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await runOnce(controlPlane, await connectAgent({ name: "agent-a" }));
	const hold = await holdApi(page, "/projects/default/dashboard");
	await page.goto("/p/default");
	await expect(page.getByRole("status", { name: "加载中" }).first()).toBeVisible();
	hold.release();
	await expect(region(page, "最近结束")).toBeVisible();

	await page.unrouteAll();
	const outage = await failApi(page, "/projects/default/dashboard");
	await page.reload();
	const error = page.getByRole("alert");
	await expect(error).toContainText("无法加载控制台数据");
	await expect(error).toContainText("GET /api/projects/default/dashboard → 503 unavailable");
	await outage.restore();
	await error.getByRole("button", { name: "重试" }).click();
	await expect(region(page, "最近结束")).toBeVisible();
});

test("计数：失败为 0 时是中性色，有失败时才着失败色", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const RUNNING = 0;
	const FAILED = 4;
	const color = (index: number) =>
		counts(page)
			.locator("b")
			.nth(index)
			.evaluate((el) => getComputedStyle(el).color);
	const agent = await connectAgent({ name: "agent-a", slots: 2 });
	const scenario = await runOnce(controlPlane, agent);
	await page.goto("/p/default");
	await expect(counts(page)).toContainText("失败 0");
	const neutral = await color(RUNNING);
	expect(await color(FAILED)).toBe(neutral);

	await triggerRun(controlPlane, scenario);
	await agent.fail(await agent.nextAssign(), "出错了");
	await page.reload();
	await expect(counts(page)).toContainText("失败 1");
	expect(await color(FAILED)).not.toBe(neutral);
});

test("脉冲：每个运行只在运行块的状态标签上脉冲一处；线路、进行中的节点和 Agent 列的状态点静止", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	await expect(block(page, "撮合压测")).toBeVisible();
	const pulses = await page.evaluate(() =>
		document
			.getAnimations()
			.filter((a) => a instanceof CSSAnimation && a.animationName === "status-pulse")
			.map(
				(a) =>
					((a as CSSAnimation).effect as KeyframeEffect).target?.closest("[data-status]")
						?.textContent,
			),
	);
	expect(pulses).toEqual(["运行中", "运行中"]);
});
