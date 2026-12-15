import type { Page } from "@playwright/test";
import type { ActionEventInit, AssignedTask } from "../../server/test/support/fake-agent.js";
import { actionTable } from "./actions-support";
import { expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";
import {
	brush,
	FAILED,
	nodeRow,
	timeline,
	timelineBody,
	tracksOf,
	tracksScenario,
} from "./timeline-tracks-support";

// 运行监控「详情」时间线上的动作轨道（规格 #345，#359）：有动作的节点下面多「动作」轨道，有嵌套的动作时再多「子动作」（#809），
// 全程看时太密的画成密度带，放大后一个个画出来；范围里的节点用白色短条标出，打开和换范围时滚到它。

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });

test("有嵌套动作的节点下面多两条轨道，随链一起收起；可访问名称概括轨道、指向下方的动作表", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await tracksScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tracks = tracksOf(page, "verify");
	await expect(tracks).toHaveAccessibleName(
		new RegExp(
			`^verify 的动作轨道：正在做「保持 4 小时」；「下单」从 \\d\\d:\\d\\d:\\d\\d 起只计数；${FAILED} 个失败的动作；` +
				"少见的动作「重连撮合网关」；1 个标记；有的时段只读到了个数，实际分布不知道；" +
				"有的时段有一部分只读到了个数，那部分实际分布不知道。逐个查看见下方动作表$",
		),
	);
	await expect(tracks).toHaveRole("img");
	await expect(tracks.locator('[data-track="top"]')).toContainText("动作");
	await expect(tracks.locator('[data-track="child"]')).toContainText("└ 子动作");
	// 只有 verify 记录了动作：fetch、probe 下面没有轨道。
	await expect(timeline(page).locator("[data-action-tracks]")).toHaveCount(1);

	const top = tracks.locator('[data-track="top"]');
	const child = tracks.locator('[data-track="child"]');
	// 最外层三个动作一条条画出来，进行中的「保持 4 小时」写着名字。
	await expect(top.locator("[data-track-item]")).toHaveCount(3);
	await expect(top).toContainText("保持 4 小时");
	// 全程：每 5ms 一个的「下单」太密，画成密度带；第 3.5 秒起只计数，画成斜纹；失败的是红色竖线，「重连撮合网关」
	// 是白色竖线，标记是小旗。
	await expect(child.locator("[data-band]").first()).toBeVisible();
	// 只有个数、没有明细的那一段：点状加虚线边，和实心的密度带分得开；悬停写明实际分布不知道（#379）。
	const unread = child.locator('[data-band][data-unread="all"]').first();
	await expect(unread).toBeVisible();
	await expect(unread).toHaveAttribute("title", /只读到了个数.*实际分布不知道/);
	// 读到的和平均出来的混在同一段：照样实心、叠点状，悬停说清只有一部分是平均的（#1295）。
	const mixed = child.locator('[data-band][data-unread="part"]').first();
	await expect(mixed).toBeVisible();
	await expect(mixed).toHaveAttribute("title", /有一部分只读到了个数.*实际分布不知道/);
	// 完整读到的段两个属性都没有，分得出来。
	await expect(child.locator("[data-band]:not([data-unread])").first()).toBeVisible();
	await expect(child.locator("[data-count-only]")).toHaveCount(1);
	await expect(child.locator('[data-tone="failed"]')).toHaveCount(FAILED);
	await expect(child.locator('[data-tone="rare"]')).toHaveCount(1);
	await expect(child.locator("svg[data-track-item]")).toHaveCount(1);

	// 收起主链：verify 那一行和它的轨道一起收起；汇总模式也一样。
	const main = timeline(page).locator("[data-chain-row]").first().getByRole("button");
	await main.click();
	await expect(tracks).toHaveCount(0);
	await main.click();
	await expect(tracks).toBeVisible();
	await timeline(page).getByRole("button", { name: "汇总" }).click();
	await expect(tracks).toHaveCount(0);
	await timeline(page).getByRole("button", { name: "展开节点" }).click();
	await expect(tracks).toBeVisible();
});

test("放大以后分得开的一个个画出来，窗口外的不画", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await tracksScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const child = tracksOf(page, "verify").locator('[data-track="child"]');
	await expect(child.locator("[data-band]").first()).toBeVisible();
	// 运行已经 14 秒，时间轴是 20 秒；verify 第 2 次在第 9 秒开始。拖选第 11.1 到 12.1 秒：它开始后的 2.1 到 3.1 秒。
	await brush(page, child, 0.555, 0.605);
	await expect(page.getByTestId("zoom-range")).toBeVisible();
	await expect(child.locator("[data-band]")).toHaveCount(0);
	// 每 5ms 一个，1 秒里 200 个左右，一个个画出来；窗口外的 400 多个不画。
	await expect
		.poll(async () => {
			const n = await child.locator('[data-tone="plain"]').count();
			return n >= 190 && n <= 205;
		})
		.toBe(true);
	// 最外层只有「保持 4 小时」在窗口里，裁到窗口的右端；结束在窗口以前的「预热」不画。
	const top = tracksOf(page, "verify").locator('[data-track="top"]');
	await expect(top.locator("[data-track-item]")).toHaveCount(1);
	await expect(top).toContainText("保持 4 小时");
});

test("放大到一段没有明细的早段：不按个数画满带，图上和读屏名称都说实际分布不知道（#379）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	const { agent } = running;
	const verify = running.tasks.verify as AssignedTask;
	const start = clock.now().getTime() - 3_000;
	// 最外层「保持 4 小时」一直在做；里面「下单」第 2 秒起每 2ms 一个，600 个。明细 601 条，比最新一页（500 条）多：
	// 时间线只读得到第 2.2 秒起的那些，更早的那一段只知道个数。
	const events: ActionEventInit[] = [agent.actionStart(1, "保持 4 小时", start)];
	for (let k = 0; k < 600; k++) {
		const at = start + 2_000 + k * 2;
		events.push(
			agent.actionStart(100 + k, "下单", at, { parent: 1 }),
			agent.actionEnd(100 + k, "success", at + 1),
		);
	}
	agent.actions(verify, events);
	const name = (n: string, total: number) => ({
		name: n,
		total,
		failed: 0,
		reported: total,
		capped_ts: null,
		capped_mono: null,
	});
	agent.actionSummary(verify, {
		total: 601,
		reported: 601,
		names: [name("保持 4 小时", 1), name("下单", 600)],
		running: [
			{ id: 1, parent: null, depth: 0, name: "保持 4 小时", fields: {}, ...agent.stamp(start) },
		],
		recent: [],
		recent_failed: [],
	});
	await agent.sync();
	await openMonitor(page, clock, running.runId);
	const tracks = tracksOf(page, "verify");
	const child = tracks.locator('[data-track="child"]');
	await expect(child.locator("[data-band]").first()).toBeVisible();
	// 时间轴 20 秒，verify 第 2 次在第 11 秒（刚才 3 秒前）；「下单」第 2 秒起才有。拖选它开始后的 0.2 到 1.2 秒：
	// 这一段里一个明细都没有，以前把没读到的个数平均铺开，照样画满一条带。
	await brush(page, child, 0.56, 0.61);
	await expect(page.getByTestId("zoom-range")).toBeVisible();
	await expect(child.locator("[data-band]")).toHaveCount(0);
	await expect(child.locator("[data-unread]")).toHaveCount(0);
	// 窗口里读过了（没有动作），窗口以外没读到的那些仍然只有个数：读屏名称和图例照旧说明实际分布不知道。
	await expect(tracks).toHaveAccessibleName(/有的时段只读到了个数，实际分布不知道/);
	await expect(timeline(page).getByRole("list", { name: "图例" })).toContainText("实际分布不知道");
});

test("打开时滚到地址里的节点并用白色短条标出；轨道晚到、版面变高以后仍然对准", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const { runId } = await tracksScenario(controlPlane, connectAgent, clock);
	// 摘要晚 1 秒才到：页面先按没有轨道的版面滚到 probe，轨道出现后 verify 下面多出两行，把 probe 往下推。
	await page.route("**/api/tasks/*/actions/summary", async (route) => {
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await route.continue();
	});
	await openMonitor(page, clock, runId, "probe");
	const probe = nodeRow(page, "probe");
	await expect(probe).toHaveAttribute("data-selected", "true");
	await expect(probe).toHaveCSS("box-shadow", /2px 0px 0px 0px inset/);
	await expect(probe).toBeInViewport({ ratio: 1 });
	await expect(tracksOf(page, "verify")).toBeVisible();
	await expect(probe).toBeInViewport({ ratio: 1 });
	await expect(nodeRow(page, "verify")).not.toHaveAttribute("data-selected");
});

test("在「动作」页签换范围（切尝试）时，时间线滚回那个节点", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const { runId } = await tracksScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId, "verify", "actions");
	await expect(actionTable(page)).toBeVisible();
	const verify = nodeRow(page, "verify");
	await expect(verify).toBeInViewport({ ratio: 1 });
	// 时间线调矮，再自己往下滚：verify 滚出了视野。
	const handle = page.getByRole("separator", { name: "调整时间线高度" });
	await handle.focus();
	for (let i = 0; i < 6; i++) await handle.press("ArrowUp");
	// 每次都重新取时间线的坐标：调高之后版面还在变，取早了滚轮会落在时间线外。
	const scrollAway = () =>
		expect(async () => {
			const body = await timelineBody(page).boundingBox();
			if (!body) throw new Error("没有时间线");
			await page.mouse.move(body.x + body.width / 2, body.y + body.height / 2);
			await page.mouse.wheel(0, 400);
			await expect(verify).not.toBeInViewport({ timeout: 500 });
		}).toPass();
	await scrollAway();

	const attempts = panel(page).getByRole("group", { name: "尝试" });
	await attempts.getByRole("button", { name: "第 1 次尝试" }).click();
	await expect(verify).toBeInViewport({ ratio: 1 });
	await expect(verify).toHaveAttribute("data-selected", "true");

	await scrollAway();
	await attempts.getByRole("button", { name: "第 2 次尝试" }).click();
	await expect(verify).toBeInViewport({ ratio: 1 });
});

test("1280×800：版面分成几段，首屏就能看到动作表；收起时间线、拖高底部面板都不把面板挤出窗口", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const { runId } = await tracksScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId, "verify", "actions");
	const table = actionTable(page);
	await expect(table.getByRole("columnheader", { name: "开始" })).toBeInViewport();
	await expect(table.locator("tr[data-action-id]").first()).toBeInViewport();
	// 时间线主体拿的是图表预留（300px）和底部面板要的高度之外剩下的（#809），不超过 420px。
	await expect
		.poll(async () => (await timelineBody(page).boundingBox())?.height)
		.toBeLessThanOrEqual(420);

	const bp = panel(page);
	const bottom = async () => {
		const box = await bp.boundingBox();
		return box ? box.y + box.height : Number.POSITIVE_INFINITY;
	};
	const handle = page.getByRole("separator", { name: "调整底部面板高度" });
	const b = await handle.boundingBox();
	if (!b) throw new Error("没有拖动条");
	await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
	await page.mouse.down();
	await page.mouse.move(b.x + b.width / 2, b.y - 400, { steps: 6 });
	await page.mouse.up();
	await expect.poll(bottom).toBeLessThanOrEqual(800);
	await expect(table.locator("tr[data-action-id]").first()).toBeInViewport();

	// 收起时间线：只剩标题行，让出的高度给下面的图表和底部面板。
	const charts = page.getByRole("region", { name: "图表工作区" });
	const below = async () =>
		((await charts.boundingBox())?.height ?? 0) + ((await bp.boundingBox())?.height ?? 0);
	const belowBefore = await below();
	const bodyBefore = (await timelineBody(page).boundingBox())?.height ?? 0;
	await timeline(page).getByRole("button", { name: "收起时间线" }).click();
	await expect(timelineBody(page)).toBeHidden();
	await expect(timeline(page).getByRole("button", { name: "展开时间线" })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await expect.poll(below).toBeGreaterThanOrEqual(belowBefore + bodyBefore - 2);
	await expect.poll(bottom).toBeLessThanOrEqual(800);
	await timeline(page).getByRole("button", { name: "展开时间线" }).click();
	await expect(nodeRow(page, "verify")).toBeInViewport({ ratio: 1 });
});

test("只有一层动作的节点没有「子动作」轨道；图例只列这次运行里出现了的种类（#809）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	const { agent } = running;
	const verify = running.tasks.verify as AssignedTask;
	const start = clock.now().getTime() - 3_000;
	agent.actions(verify, [
		agent.actionStart(1, "连接撮合网关", start),
		agent.actionEnd(1, "success", start + 400),
		agent.actionStart(2, "预热", start + 500),
		agent.actionEnd(2, "success", start + 1_500),
	]);
	const done = (id: number, name: string, from: number, to: number) => ({
		id,
		parent: null,
		depth: 0,
		name,
		fields: {},
		...agent.stamp(from),
		end_ts: agent.stamp(to).ts,
		end_mono: agent.stamp(to).mono,
		result: "success" as const,
		reason: null,
	});
	const name = (n: string) => ({
		name: n,
		total: 1,
		failed: 0,
		reported: 1,
		capped_ts: null,
		capped_mono: null,
	});
	agent.actionSummary(verify, {
		total: 2,
		reported: 2,
		names: [name("连接撮合网关"), name("预热")],
		running: [],
		recent: [
			done(2, "预热", start + 500, start + 1_500),
			done(1, "连接撮合网关", start, start + 400),
		],
		recent_failed: [],
	});
	await agent.sync();
	// 图例两套都显示的宽度（窄于 1536 时有动作轨道就只留动作轨道的图例）。
	await page.setViewportSize({ width: 1600, height: 900 });
	await openMonitor(page, clock, running.runId);

	const tracks = tracksOf(page, "verify");
	await expect(tracks.locator('[data-track="top"] [data-track-item]')).toHaveCount(2);
	await expect(tracks.locator("[data-track]")).toHaveCount(1);
	await expect(tracks.locator('[data-track="child"]')).toHaveCount(0);

	// 这次运行里有完成、执行中、失败的尝试和排队，没有等待子流程结束、取消、停止；动作只有一般的动作。
	const legend = timeline(page).getByRole("list", { name: "图例" }).getByRole("listitem");
	await expect(legend).toHaveText(["完成", "执行中", "失败尝试", "排队", "动作"]);
});
