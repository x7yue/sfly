// 控制台右栏：Agent 的槽位、排队与状态，场景列的排序与上次运行，右栏的空状态与加载失败。

import type { Page } from "@playwright/test";
import { MIN_AGENT_VERSION } from "../../server/src/agents/min-agent-version.js";
import { actAs } from "../../server/test/support/credentials.js";
import type { FakeAgent } from "../../server/test/support/fake-agent.js";
import { setAgentDisabled } from "./agent-admin-support";
import { type E2eFixtures, expect, test } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";
import { seedWall } from "./wall-support";

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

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

test("Agent 列：每台 Agent 的槽位格写节点、场景和已执行时长，空闲槽合并；不放正在做和关注项；离线的不画空闲槽、不写占用数", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { linux: agent, probe } = await seedWall({ page, controlPlane, connectAgent, clock });
	// probe 正在做一个动作、上报了进度，场景没设关注项所以有主指标：Agent 管理页的槽位格会写出这些，控制台的紧凑槽位格不写。
	agent.actionSummary(probe, {
		total: 1,
		reported: 1,
		running: [
			{
				id: 1,
				parent: null,
				depth: 0,
				name: "保持 4 小时",
				fields: {},
				...agent.stamp(clock.now().getTime()),
			},
		],
	});
	agent.progress(probe, 3, 10, "第 3 批");
	await agent.sync();
	await page.goto("/p/default");
	const agents = region(page, "Agent");
	await expect(agents).toContainText("1 / 2 在线");
	const linux = agents.getByRole("region", { name: "agent-linux" });
	await expect(linux).toContainText("1 / 4 占用");
	const slots = linux.getByRole("list").getByRole("listitem");
	await expect(slots).toHaveText(["probe撮合压测15s", "3 个槽位空闲"]);
	await expect(slots.first()).toHaveAccessibleName("节点 probe，场景 撮合压测");
	await expect(linux.getByTestId("slot-activity")).toHaveCount(0);

	const mac = agents.getByRole("region", { name: "agent-mac" });
	await expect(mac).toContainText("离线");
	await expect(mac).not.toContainText("占用");
	await expect(mac.getByRole("listitem")).toHaveCount(0);
	await expect(agents.getByRole("link", { name: "管理" })).toHaveAttribute(
		"href",
		"/p/default/agents",
	);
});

test("Agent 列：排队等这台 Agent 的任务数写在槽位下面", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 1 });
	await runOnce(controlPlane, agent);
	const scenario = await createScenario(controlPlane, "排队", scenarioUsing("agent-a"));
	await triggerRun(controlPlane, scenario);
	await agent.nextAssign();
	await triggerRun(controlPlane, scenario);
	await page.goto("/p/default");
	const row = region(page, "Agent").getByRole("region", { name: "agent-a" });
	await expect(row).toContainText("1 / 1 占用");
	await expect(row).toContainText("排队 1");
	await expect(row.getByRole("listitem")).toHaveCount(1);
});

test("Agent 列：不是「在线」的状态写在名称行（安装节点包中）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 2 });
	await runOnce(controlPlane, agent);
	agent.send({
		case: "install",
		value: {
			package: "demo-checks",
			version: "1.2.0",
			state: 1,
			taskId: "t-1",
			installedPackages: [],
		},
	});
	await page.goto("/p/default");
	const row = region(page, "Agent").getByRole("region", { name: "agent-a" });
	await expect(row).toContainText("安装中");
	await expect(row).toContainText("0 / 2 占用");
});

test("Agent 列：准备环境中、版本不一致的 Agent 接不了新任务，不画空闲槽、不写占用数；准备环境中写在名称行", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 2 });
	await runOnce(controlPlane, agent);
	await connectAgent({ name: "agent-prep", slots: 2 }, { preparing: true });
	await connectAgent({ name: "agent-old", slots: 2, agentVersion: MIN_AGENT_VERSION });
	await page.goto("/p/default");
	const agents = region(page, "Agent");
	await expect(agents.getByRole("region", { name: "agent-a" })).toContainText("2 个槽位空闲");
	for (const [name, status] of [
		["agent-prep", "准备环境中"],
		["agent-old", "版本不一致"],
	] as const) {
		const row = agents.getByRole("region", { name });
		await expect(row).toContainText(status);
		await expect(row).not.toContainText("占用");
		await expect(row).not.toContainText("槽位空闲");
	}
});

test("右栏没有 Agent、没有场景时写明；场景列加载中显示骨架，加载失败显示错误详情", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const scenario = await runOnce(controlPlane, await connectAgent({ name: "agent-a" }));
	// 场景全部归档：列表里没有可列的场景。
	const archived = await controlPlane.fetch(`/orchestrations/${scenario}/archive`, {
		method: "POST",
		headers: { ...actAs("tester") },
	});
	expect(archived.ok).toBe(true);
	// 接口没有删除 Agent 的操作：让 Agent 列表返回空，相当于一台 Agent 都没有。
	await page.route("**/api/projects/default/agents", async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), agents: [] } });
	});
	// 场景列表（不含归档）的请求先挂起，看加载状态。
	const list = (url: URL) => url.pathname === "/api/projects/default/orchestrations";
	let release: () => void = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(list, async (route) => {
		await released;
		await route.continue();
	});
	await page.goto("/p/default");
	const scenarios = region(page, "场景");
	await expect(scenarios.locator('[data-slot="skeleton"]').first()).toBeVisible();
	release();
	await expect(scenarios).toContainText("没有场景");
	const agents = region(page, "Agent");
	await expect(agents).toContainText("还没有 Agent 连接");
	await expect(agents.getByRole("link", { name: "打开 Agent 管理查看安装命令" })).toHaveAttribute(
		"href",
		"/p/default/agents",
	);

	await page.unroute(list);
	await page.route(list, (route) =>
		route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "unavailable", message: "控制面暂时不可用" } }),
		}),
	);
	await page.reload();
	await expect(scenarios.getByRole("alert")).toContainText("无法加载场景");
});

test("场景列：按最近一次运行的时间排序，写上次运行的结果，从没运行过的写「从未运行」；点一行进入画布", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { stress } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const scenarios = region(page, "场景");
	await expect(scenarios).toContainText("场景5");
	const rows = scenarios.getByRole("list").getByRole("link");
	await expect(rows).toHaveText([
		"撮合压测运行中",
		"夜间巡检运行中",
		"订单链路失败01-01 08:05",
		"巡检成功01-01 08:00",
		"草稿从未运行",
	]);
	await rows.first().click();
	await expect(page).toHaveURL(new RegExp(`/orchestrations/${stress}$`));
});

test("Agent 面板：计数分母不含已停用的 Agent，后面写「1 台已停用」；停用的 Agent 写「已停用」，不画空闲槽（#492）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agents = [];
	for (const name of ["agent-a", "agent-b", "agent-c"]) {
		agents.push(await connectAgent({ name, agentVersion: controlPlane.version, slots: 2 }));
	}
	// 环境里出现过一个运行，控制台才是实况墙（之前是「开始使用」）。
	await runOnce(controlPlane, agents[0] as FakeAgent);
	await page.goto("/p/default");
	const panel = region(page, "Agent");
	// 侧栏「Agent 管理」旁的数和面板标题同一个口径：已停用的不算在总数里。
	const sidebarCount = page.getByRole("link", { name: /Agent 管理/ });
	await expect(panel).toContainText("3 / 3 在线");
	await expect(sidebarCount).toContainText("3/3");
	await expect(panel).not.toContainText("已停用");

	await setAgentDisabled(controlPlane, "agent-c", true);
	// 页面每 5 秒重新读一次 Agent 列表。
	await expect(panel).toContainText("2 / 2 在线 · 1 台已停用", { timeout: 15_000 });
	await expect(sidebarCount).toContainText("2/2");
	await expect(sidebarCount).not.toContainText("2/3");
	const stopped = panel.getByRole("region", { name: "agent-c", exact: true });
	await expect(stopped).toContainText("已停用");
	await expect(stopped).not.toContainText("离线");
	// 停用的 Agent 不接任务：不画空闲槽。
	await expect(stopped.getByRole("list")).toHaveCount(0);
	await expect(panel.getByRole("region", { name: "agent-b", exact: true })).toContainText("在线");
});
