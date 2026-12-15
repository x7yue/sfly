// 视觉回归：场景页与运行抽屉。基线在 e2e/__screenshots__/visual-scenarios.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import { actAs } from "../../server/test/support/credentials.js";
import { LogLevel } from "../../server/test/support/fake-agent.js";
import { type E2eFixtures, expect, test } from "./fixtures";
import { logLine, metricPackage, pingPoints } from "./monitor-scenario";
import { PARAM_SCENARIO } from "./run-drawer-scenario";
import {
	createFeishuBot,
	createScenario,
	publishPackage,
	scenarioUsing,
	setRunNotification,
	triggerRun,
} from "./support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

async function scenarios(
	controlPlane: E2eFixtures["controlPlane"],
	connectAgent: E2eFixtures["connectAgent"],
	clock: E2eFixtures["clock"],
) {
	const linux = await connectAgent({ name: "agent-linux", slots: 4 });
	await (await connectAgent({ name: "agent-mac" })).disconnect();
	await publishPackage(controlPlane);
	const describe = (id: string, description: string) =>
		controlPlane.fetch(`/orchestrations/${id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json", ...actAs("tester") },
			body: JSON.stringify({ description }),
		});
	const ping = (id: string, agent?: string) => ({
		id,
		kind: "package",
		package: "demo-checks",
		node: "ping",
		inputs: { host: "h" },
		...(agent ? { agent } : {}),
	});
	const chain = (ids: string[]) =>
		ids.slice(1).map((to, i) => ({ from: ids[i], to, kind: "chain" }));

	const stress = await createScenario(controlPlane, "撮合压测 · 高并发下单", {
		default_agent: "agent-linux",
		nodes: [
			{ id: "entry", kind: "entry" },
			ping("prepare"),
			{ id: "fan", kind: "async" },
			...["warmup", "load", "verify", "report", "cleanup"].map((id) => ping(id)),
			{ id: "risk", kind: "subflow_entry", name: "risk" },
			ping("rk_watch", "agent-mac"),
			ping("rk_verify", "agent-mac"),
		],
		edges: [
			...chain(["entry", "prepare", "fan", "warmup", "load", "verify", "report", "cleanup"]),
			...chain(["risk", "rk_watch", "rk_verify"]),
			{ from: "fan", to: "risk", kind: "dispatch" },
		],
		packages: { "demo-checks": "1.2.0" },
	});
	await describe(stress, "模拟早高峰下单流量，同时由风控子流程核对拦截结果。");
	const daily = await createScenario(controlPlane, "日终数据处理", {
		...scenarioUsing("agent-linux"),
		nodes: [{ id: "entry", kind: "entry" }, ping("extract"), ping("load"), ping("check")],
		edges: chain(["entry", "extract", "load", "check"]),
	});
	await describe(daily, "每日 18:00 抽取交易数据、入库并核对总账。");
	await createScenario(controlPlane, "登录冒烟");

	await triggerRun(controlPlane, daily);
	await linux.fail(await linux.nextAssign());
	clock.advance(120_000);
	await triggerRun(controlPlane, stress);
	await linux.succeed(await linux.nextAssign());
	await linux.nextAssign();
	clock.advance(20_000); // 不超过租约（30 秒），warmup 仍在执行
}

test("场景卡片", async ({ page, controlPlane, connectAgent, clock }) => {
	await scenarios(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/orchestrations");
	await expect(page.getByRole("article")).toHaveCount(3);
	await expect(page.getByRole("article", { name: "日终数据处理" })).toContainText("失败");
	await expect(page).toHaveScreenshot("scenarios.png");
});

test("场景表格", async ({ page, controlPlane, connectAgent, clock }) => {
	await scenarios(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/orchestrations?view=table");
	await expect(page.getByRole("row")).toHaveCount(4);
	await expect(page).toHaveScreenshot("scenarios-table.png");
});

test("场景的更多菜单", async ({ page, controlPlane, connectAgent, clock }) => {
	await scenarios(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "撮合压测 · 高并发下单" }).getByLabel("更多操作").click();
	await expect(page.getByRole("menu")).toBeVisible();
	await expect(page).toHaveScreenshot("scenarios-menu.png");
});

test("还没有场景", async ({ page }) => {
	await page.goto("/orchestrations");
	await expect(page.getByRole("region", { name: "还没有场景" })).toBeVisible();
	await expect(page).toHaveScreenshot("scenarios-empty.png");
});

test("运行抽屉：入口参数与触发前检查", async ({ page, controlPlane, connectAgent }) => {
	await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "巡检" }).getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	await drawer.getByRole("textbox", { name: /^api_token / }).fill("tok-live");
	// 必填的 host 留空：显示字段错误。
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await expect(drawer.getByText("必填")).toBeVisible();
	// 只截抽屉：背后的列表定时刷新，与抽屉无关。
	await expect(drawer).toHaveScreenshot("run-drawer-form.png");
});

test("运行抽屉：运行摘要", async ({ page, controlPlane, connectAgent, clock }) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane, metricPackage());
	await createScenario(controlPlane, "巡检", PARAM_SCENARIO);
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "巡检" }).getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	await drawer.getByRole("textbox", { name: /^host/ }).fill("10.0.0.8");
	await drawer.getByRole("textbox", { name: /^api_token / }).fill("tok-live");
	await drawer.getByRole("button", { name: "触发运行" }).click();
	const task = await agent.nextAssign();
	// 等实时推送接上（节点显示为执行中）再上报进度与日志。
	await expect(drawer.getByRole("list", { name: "进行中的节点" })).toContainText("执行中");
	agent.progress(task, 40, 100, "第 40 步");
	agent.logs(task, [
		logLine(clock, 1, "连接 10.0.0.8"),
		logLine(clock, 2, "丢包率偏高", LogLevel.WARN, 1000),
	]);
	agent.metrics(task, pingPoints(clock.now().getTime(), 0, 20));
	await expect(drawer.getByRole("list", { name: "最新日志" })).toContainText("丢包率偏高");
	await expect(drawer).toContainText("40 / 100");
	await expect(drawer.locator('[data-primary-metric="level"] [data-sparkline]')).toBeVisible();
	// 只截抽屉（背后的列表与触发通知不在内）；运行 ID 是随机的，遮住。
	await expect(drawer).toHaveScreenshot("run-drawer-summary.png", {
		mask: [drawer.locator('[data-slot="run-id"]')],
	});
});

test("运行抽屉：运行通知的状态", async ({ page, controlPlane, connectAgent, feishu }) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createFeishuBot(
		controlPlane,
		"压测群",
		feishu.webhookUrl("5b1c7e90-3d42-4a6f-8e0b-9c2d4f6a8b10"),
	);
	const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-a"));
	await setRunNotification(controlPlane, scenario, { bot: "压测群" });
	feishu.reply({ code: 19024, msg: "Key Words Not Found" });
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "巡检" }).getByRole("button", { name: "运行" }).click();
	const drawer = page.getByRole("dialog", { name: "运行 · 巡检" });
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await agent.fail(await agent.nextAssign(), "boom");
	await expect(drawer.getByRole("group", { name: "运行通知" })).toContainText("投递失败", {
		timeout: 15_000,
	});
	await expect(drawer).toHaveScreenshot("run-drawer-notification.png", {
		mask: [drawer.locator('[data-slot="run-id"]')],
	});
});

test("场景的运行通知设置：机器人已被删除时的提示", async ({ page, controlPlane, feishu }) => {
	await createFeishuBot(controlPlane, "压测群", feishu.webhookUrl("a"));
	await createFeishuBot(controlPlane, "告警群", feishu.webhookUrl("b"));
	const scenario = await createScenario(controlPlane, "订单压测", scenarioUsing("agent-a"));
	await setRunNotification(controlPlane, scenario, {
		bot: "压测群",
		trigger: "failed_or_cancelled",
		title: "【订单压测-A 环境】",
		note: "环境 A，负责人 <at id=ou_1></at>",
	});
	await controlPlane.fetch("/projects/default/feishu-bots/%E5%8E%8B%E6%B5%8B%E7%BE%A4", {
		method: "DELETE",
		headers: { ...actAs("tester") },
	});
	await page.goto("/orchestrations");
	await page.getByRole("article", { name: "订单压测" }).getByLabel("更多操作").click();
	await page.getByRole("menuitem", { name: "运行通知…" }).click();
	const dialog = page.getByRole("dialog", { name: "运行通知" });
	await expect(dialog.getByRole("alert")).toContainText("已被删除");
	await expect(dialog).toHaveScreenshot("run-notification-dialog.png");
});
