// Agent 管理页（原型 #agents）的槽位格与排队：占用格子的任务写节点、场景、运行编号与已执行时长，空闲槽合并成一条矮条，排队任务列在格子下面。

// 控制面版本固定为 1.2.3：与它一致的 Agent 才会被派任务（ADR 0014）。

import type { Page } from "@playwright/test";
import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { setFocusItems } from "./focus-support";
import { runningScenario } from "./monitor-scenario";
import {
	createScenario,
	elapseWithHeartbeats,
	publishPackage,
	scenarioUsing,
	triggerRun,
	withSubflow,
} from "./support";

test.use({ controlPlaneOptions: { version: "1.2.3" } });

const NAMES = { probe: "探测主机", subflow: "巡检子流程" };

/** 一台 Agent 的机架（面板的名称是 Agent 名称）。 */
const rack = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 机架头部：状态、告警、名称、版本、系统、对外地址、最后在线。 */
const header = (page: Page, name: string) => rack(page, name).locator("header");

/** 机架里的槽位格：占用的格子和合并的空闲条。 */
const slotCells = (page: Page, name: string) =>
	rack(page, name).getByRole("list", { name: "槽位" }).locator(":scope > li");

const queued = (page: Page, name: string) =>
	rack(page, name).getByRole("list", { name: "排队的任务" }).getByRole("listitem");

const HOUR_43 = (60 + 43) * 60_000;

test("槽位格：占用的格子写节点、场景、运行编号、所在链、尝试号、节点类型和已执行时长；空闲的槽位合并成一行矮条，没有槽位编号", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-busy", slots: 4 });
	await publishPackage(controlPlane);
	const named = scenarioUsing("agent-busy");
	const runId = await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", {
			...named,
			nodes: named.nodes.map((n) => (n.id === "ping" ? { ...n, display_name: "探测主机" } : n)),
		}),
	);
	await agent.nextAssign();
	await elapseWithHeartbeats(clock, [agent], 90_000);

	await page.goto("/agents");
	const cells = slotCells(page, "agent-busy");
	await expect(cells).toHaveCount(2);
	const cell = cells.first();
	await expect(cell).toContainText("探测主机（ping）");
	await expect(cell).toContainText("巡检");
	await expect(cell).toContainText(runId.slice(0, 8));
	await expect(cell).toContainText("主链 · 第 1 次尝试 · demo-checks/ping");
	await expect(cell).toContainText("1m 30s");
	// 连续的空闲槽合并成一行，不随旁边的格子拉伸。
	const idle = cells.nth(1);
	await expect(idle).toHaveText("3 个槽位空闲");
	const cellHeight = (await cell.boundingBox())?.height ?? 0;
	const idleHeight = (await idle.boundingBox())?.height ?? 0;
	expect(idleHeight).toBeGreaterThan(0);
	expect(idleHeight).toBeLessThan(cellHeight);
	await expect(rack(page, "agent-busy")).toContainText("1 / 4 占用");
	// 系统里没有槽位身份，不写「槽 1」这样的编号。
	await expect(rack(page, "agent-busy")).not.toContainText(/槽 ?\d/);

	// 已执行时长跟着控制面时间走。
	await elapseWithHeartbeats(clock, [agent], 60_000);
	await expect(cell).toContainText("2m 30s", { timeout: 15_000 });
});

test("槽位格：槽位占满时没有空闲条；还在准备的任务写「准备中」，不写时长", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-small", slots: 2 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-small"));
	await triggerRun(controlPlane, scenario);
	await triggerRun(controlPlane, scenario);
	await agent.nextAssign();
	await agent.nextAssign({ start: false });

	await page.goto("/agents");
	const cells = slotCells(page, "agent-small");
	await expect(cells).toHaveCount(2);
	await expect(cells.nth(0)).not.toContainText("准备中");
	await expect(cells.nth(1)).toContainText("准备中");
	await expect(rack(page, "agent-small")).toContainText("2 / 2 占用");
	await expect(rack(page, "agent-small")).not.toContainText("槽位空闲");
});

test("槽位格：Agent 断线后租约到期前还占着槽位的任务照常列出，但不写空闲条和占用数", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-busy", slots: 4 });
	await publishPackage(controlPlane);
	await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("agent-busy")),
	);
	await agent.nextAssign();
	await agent.disconnect();

	await page.goto("/agents");
	await expect(header(page, "agent-busy").locator("[data-status]")).toHaveText("离线");
	await expect(slotCells(page, "agent-busy")).toHaveCount(1);
	await expect(slotCells(page, "agent-busy").first()).toContainText("巡检");
	await expect(rack(page, "agent-busy")).not.toContainText("空闲");
	await expect(rack(page, "agent-busy")).not.toContainText("占用");
});

test("槽位格：子流程里的任务写子流程名称，主链的任务写「主链」；可访问名称写出节点和场景", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-busy", slots: 4 });
	await publishPackage(controlPlane);
	await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "撮合", withSubflow("agent-busy", NAMES)),
	);
	await agent.nextAssign();
	await agent.nextAssign();

	await page.goto("/agents");
	const main = slotCells(page, "agent-busy").filter({ hasText: "探测主机" });
	await expect(main).toContainText("主链 · 第 1 次尝试");
	await expect(main).toHaveAccessibleName("节点 探测主机（probe），场景 撮合");
	const inside = slotCells(page, "agent-busy").filter({ hasText: "子流程 巡检子流程" });
	await expect(inside).toContainText("子流程 巡检子流程 · 第 1 次尝试 · demo-checks/ping");
	await expect(inside).toHaveAccessibleName("节点 verify，场景 撮合");
});

test("排队的任务：列在格子下面，写排队了多久、多久后排队超时；开始执行后离开队列", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-small", slots: 1 });
	await publishPackage(controlPlane);
	const first = await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("agent-small")),
	);
	const held = await agent.nextAssign();
	const waiting = await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "拨测", scenarioUsing("agent-small")),
	);
	await elapseWithHeartbeats(clock, [agent], 90_000);

	await page.goto("/agents");
	// 排队数只写一次：在「排队的任务」的标题旁边，槽位标题里不再写（#814）。
	const headingRow = (name: string) =>
		rack(page, "agent-small").getByRole("heading", { name }).locator("..");
	await expect(headingRow("槽位")).toHaveText("槽位1 / 1 占用");
	await expect(headingRow("排队的任务")).toHaveText("排队的任务1");
	await expect(slotCells(page, "agent-small")).toHaveCount(1);
	await expect(slotCells(page, "agent-small").first()).toContainText(first.slice(0, 8));
	const row = queued(page, "agent-small");
	await expect(row).toHaveCount(1);
	await expect(row).toContainText("ping");
	await expect(row).toContainText("拨测");
	await expect(row).toContainText(waiting.slice(0, 8));
	// 排队超时默认 10 分钟：排队了 1 分 30 秒，还剩 8 分 30 秒。
	await expect(row).toContainText("排队 1m 30s · 8m 30s 后超时");

	// 槽位空出来，排队的任务开始执行。
	await agent.succeed(held, {});
	await agent.nextAssign();
	await expect(queued(page, "agent-small")).toHaveCount(0, { timeout: 15_000 });
	await expect(slotCells(page, "agent-small").first()).toContainText(waiting.slice(0, 8));
	await expect(rack(page, "agent-small")).toContainText("1 / 1 占用");
	await expect(rack(page, "agent-small")).not.toContainText("排队");
});

test("排队的任务：Agent 不在线时照样列在它名下", async ({ page, controlPlane, connectAgent }) => {
	const away = await connectAgent({ name: "agent-away" });
	await away.disconnect();
	await publishPackage(controlPlane);
	await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("agent-away")),
	);

	await page.goto("/agents");
	await expect(header(page, "agent-away").locator("[data-status]")).toHaveText("离线");
	await expect(queued(page, "agent-away")).toHaveCount(1);
	await expect(queued(page, "agent-away")).toContainText("10m 00s 后超时");
	// 离线又没有任务占着槽位：没有槽位一栏，也不写「占用」。
	await expect(rack(page, "agent-away").getByRole("heading", { name: "槽位" })).toHaveCount(0);
	await expect(slotCells(page, "agent-away")).toHaveCount(0);
	await expect(rack(page, "agent-away")).not.toContainText("占用");
});

test("槽位格：正在做的动作和已持续多久；没有动作时写进度的说明；随列表刷新，动作结束后撤掉", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	const verify = tasks.verify as AssignedTask;
	const now = clock.now().getTime();
	agent.actionSummary(verify, {
		total: 2,
		reported: 2,
		running: [
			{
				id: 1,
				parent: null,
				depth: 0,
				name: "保持 4 小时",
				fields: {},
				...agent.stamp(now - HOUR_43),
			},
			{ id: 2, parent: 1, depth: 1, name: "下单", fields: {}, ...agent.stamp(now - 5) },
		],
	});
	agent.progress(tasks.probe as AssignedTask, 3, 10, "第 3 批");
	await agent.sync();

	await page.goto("/agents");
	const withAction = slotCells(page, "agent-a").filter({ hasText: "verify" });
	const activity = withAction.getByTestId("slot-activity");
	await expect(activity).toContainText("正在");
	await expect(activity).toContainText("保持 4 小时");
	await expect(activity).toContainText("1h 43m");
	await expect(activity).not.toContainText("下单");
	await expect(withAction).toHaveAccessibleName(/，正在做 保持 4 小时(，|$)/);

	// 没有动作时写进度的说明：不写「正在」，也没有时长。
	const withProgress = slotCells(page, "agent-a").filter({ hasText: "probe" });
	await expect(withProgress.getByTestId("slot-activity")).toHaveText("第 3 批");
	await expect(withProgress).toHaveAccessibleName(/，正在做 第 3 批(，|$)/);

	// 最外层的动作换了：列表刷新后跟着变；时长随控制面时间走。
	agent.actionSummary(verify, {
		total: 3,
		reported: 3,
		running: [{ id: 3, parent: null, depth: 0, name: "收尾", fields: {}, ...agent.stamp(now) }],
	});
	await expect(activity).toContainText("收尾", { timeout: 15_000 });
	await expect(activity).not.toContainText("保持 4 小时");
	await expect(withAction).toHaveAccessibleName(/，正在做 收尾(，|$)/);

	// 动作都结束了、也没有进度：这一行撤掉。
	agent.actionSummary(verify, { total: 3, reported: 3 });
	await expect(activity).toHaveCount(0, { timeout: 15_000 });
	await expect(withAction).not.toHaveAccessibleName(/正在做/);
});

test("槽位格不写关注项：设了关注项、没设关注项（主指标）都只有正在做的一行，页面不读关注项的读数", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	agent.progress(tasks.probe as AssignedTask, 3, 10, "第 3 批");
	await agent.sync();
	const focusReads: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname.endsWith("/focus")) focusReads.push(request.url());
	});
	const probe = slotCells(page, "agent-a").filter({ hasText: "probe" });
	const verify = slotCells(page, "agent-a").filter({ hasText: "verify" });
	const noFocus = async () => {
		await expect(probe.getByTestId("slot-activity")).toHaveText("第 3 批");
		await expect(rack(page, "agent-a").getByRole("list", { name: /^这个任务的/ })).toHaveCount(0);
		for (const cell of [probe, verify]) {
			await expect(cell).not.toContainText("关注项");
			await expect(cell).not.toContainText("主指标");
			await expect(cell).not.toHaveAccessibleName(/需要注意/);
		}
	};

	// 场景没设关注项：以前槽位格写主指标（verify 的重试算异常），现在都不写。
	await page.goto("/agents");
	await noFocus();
	await expect(probe).toHaveAccessibleName(/，正在做 第 3 批$/);

	// 设了关注项（probe 的 level、total）：也不写。
	await setFocusItems(controlPlane, scenarioId, [
		{ node_id: "probe", chart: "level", title: "探活 level" },
		{ node_id: "probe", chart: "total" },
	]);
	await page.reload();
	await noFocus();
	await expect(probe).not.toContainText("探活 level");
	expect(focusReads).toEqual([]);
});
