import { canvasFocusRun, inspectorCharts, openCanvasRun } from "./canvas-focus-support";
import { inspector, nodeCard, revealNodes } from "./editor-support";
import { expect, test } from "./fixtures";
import { saveVersion, setFocusItems } from "./focus-support";
import { MONITOR_SCENARIO, metricPackage, runningScenario } from "./monitor-scenario";
import { focusChart, viewTab } from "./overview-support";
import { publishPackage } from "./support";

// 编排画布运行状态里的关注项（#819）：关注项的读数只在运行监控概览里。卡片上只写状态、进度和此刻的动作；检查器不选节点时
// 是一个去概览的链接，选中节点时列出它声明的图表（关注项在前），带「关注」开关，不写关注项的异常。

test("卡片上没有关注项：没有眼睛图标和个数、没有前两项，可访问名称里不写关注项，画布不读关注项的读数", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await canvasFocusRun(controlPlane, connectAgent, clock);
	const focusReads: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname.endsWith("/focus")) focusReads.push(request.url());
	});
	await openCanvasRun(page, clock, running);

	// fetch 有三个关注项、probe 有两个（total 没有新数据）、cleanup 有一个：卡片上都不写。
	for (const id of ["fetch", "probe", "cleanup", "verify"]) {
		const card = nodeCard(page, id);
		await expect(card.getByTestId("node-focus-count")).toHaveCount(0);
		await expect(card.getByTestId("node-focus")).toHaveCount(0);
		await expect(card.locator("[data-focus-row]")).toHaveCount(0);
		await expect(card).not.toContainText("关注项");
		await expect(card).not.toHaveAccessibleName(/关注项|需要注意/);
	}
	// 状态、进度和此刻的动作照旧。
	const probe = nodeCard(page, "probe");
	await expect(probe.getByTestId("node-activity")).toContainText("第 3 批");
	await expect(probe).toHaveAccessibleName(/^节点 probe，.+ 执行中 [\d/dhms. ]+ 正在做 第 3 批$/);
	await expect(nodeCard(page, "fetch")).toHaveAccessibleName(
		/^节点 fetch，HTTP 检查 成功 [\d.]+m?s$/,
	);
	expect(focusReads).toEqual([]);
});

test("场景没设关注项时，主指标在关注项里算异常的卡片也不画三角、名称里不写原因", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	await openCanvasRun(page, clock, running);
	// verify 是第 2 次尝试：重试是节点的事，不让主指标变成异常（#807）；画布上只有主指标本身（#819）。
	const verify = nodeCard(page, "verify");
	await expect(verify.locator("[data-primary-metric]")).toBeVisible();
	await expect(verify.locator('[data-status-dot="warn"]')).toHaveCount(0);
	await expect(verify).toHaveAccessibleName(/^节点 verify，.+ 执行中 [\d/dhms. ]+$/);
});

test("检查器不选节点时没有关注项的读数，「在运行监控里看关注项」打开这次运行的概览", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await canvasFocusRun(controlPlane, connectAgent, clock);
	await openCanvasRun(page, clock, running);
	const panel = inspector(page);
	await expect(panel.getByRole("heading", { name: "这次运行" })).toBeVisible();
	await expect(panel.getByRole("list", { name: "关注项读数" })).toHaveCount(0);
	await expect(panel.getByRole("heading", { name: /^关注项/ })).toHaveCount(0);
	await expect(panel).not.toContainText("需要注意");
	await expect(panel).not.toContainText("下单延迟");

	const link = panel.getByRole("link", { name: "在运行监控里看关注项" });
	await expect(link).toHaveAttribute("href", `/p/default/runs/${running.runId}?view=overview`);
	await link.click();
	await expect(page).toHaveURL(new RegExp(`/runs/${running.runId}\\?view=overview$`));
	await expect(viewTab(page, "概览")).toHaveAttribute("aria-selected", "true");
	await expect(focusChart(page, "下单延迟")).toBeVisible();
});

test("选中节点：图表里关注项在前（按场景里的顺序），不写关注项的异常；在这里打开「关注」，概览里随之出现这一项", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await canvasFocusRun(controlPlane, connectAgent, clock);
	await openCanvasRun(page, clock, running);
	const panel = inspector(page);

	// probe：level 在作者的列表里排在 total 前面；total 没有新数据，这里不写（异常只在运行监控概览里）。
	await nodeCard(page, "probe").click();
	await expect.poll(inspectorCharts(page)).toEqual(["level", "total"]);
	await expect(panel.getByRole("article", { name: "total" })).toHaveText(/^total16关注$/);
	await expect(panel).not.toContainText("无新数据");
	await expect(panel).not.toContainText("需要注意");
	await expect(panel.getByRole("article", { name: "level" }).getByRole("img")).toHaveAccessibleName(
		"level 4",
	);

	// cleanup 还没开始执行：没有图表可画，写明原因和其中几张是关注项（场景的设置，不是读数）。
	await revealNodes(page, [nodeCard(page, "cleanup")]);
	await nodeCard(page, "cleanup").click();
	await expect(panel).toContainText(
		"还没有开始执行。开始执行以后，这里显示它声明的图表，其中 1 张是关注项。",
	);
	await expect(panel.locator("[data-node-chart]")).toHaveCount(0);

	// fetch：三张关注项按作者的顺序，没设关注项的「吞吐」在最后。
	await revealNodes(page, [nodeCard(page, "fetch")]);
	await nodeCard(page, "fetch").click();
	await expect.poll(inspectorCharts(page)).toEqual(["延迟", "请求数", "errors", "吞吐"]);
	const toggle = panel.getByRole("button", { name: "把 吞吐 设为关注项" });
	await expect(toggle).toHaveAttribute("aria-pressed", "false");
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-pressed", "true");
	await expect(panel.getByText("本场景的关注项已用 7 / 8")).toBeVisible();
	// 取消「请求数」：立即排到其他图表里；「吞吐」排在作者列表的最后一项的位置。
	await panel.getByRole("button", { name: "把 请求数 设为关注项" }).click();
	await expect.poll(inspectorCharts(page)).toEqual(["延迟", "errors", "吞吐", "请求数"]);
	await expect(panel.getByText("本场景的关注项已用 6 / 8")).toBeVisible();

	// 「在运行监控详情里打开」落到详情里的这个节点。
	await expect(panel.getByRole("link", { name: "在运行监控详情里打开 fetch" })).toHaveAttribute(
		"href",
		`/p/default/runs/${running.runId}?view=detail&node=fetch`,
	);

	// 运行监控的概览里有了「吞吐」，「请求数」撤下了。
	await page.goto(`/runs/${running.runId}?view=overview`);
	await expect(focusChart(page, "吞吐")).toBeVisible();
	await expect(focusChart(page, "请求数")).toHaveCount(0);
});

test("选中节点：这次运行的节点包版本里没有的关注项照样列在图表里，写明原因，可以取消", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	// 之后的版本升到 1.3.0，ping 多了一张图表「水位」，作者把它设为关注项；这次运行锁定的是 1.2.0，没有这张图表。
	const nodes = metricPackage().nodes.map((node) =>
		node.name === "ping"
			? { ...node, charts: [{ title: "水位", type: "line", metrics: ["level"] }] }
			: node,
	);
	await publishPackage(controlPlane, { version: "1.3.0", nodes });
	await saveVersion(controlPlane, running.scenarioId, 1, {
		...MONITOR_SCENARIO,
		packages: { "demo-checks": "1.3.0" },
	});
	await setFocusItems(controlPlane, running.scenarioId, [
		{ node_id: "probe", chart: "水位" },
		{ node_id: "probe", chart: "total" },
	]);
	await openCanvasRun(page, clock, running);
	const panel = inspector(page);

	await nodeCard(page, "probe").click();
	await expect.poll(inspectorCharts(page)).toEqual(["水位", "total", "level"]);
	const missing = panel.getByRole("article", { name: "水位" });
	await expect(missing).toContainText("这个版本的节点没有图表 水位");
	await expect(missing.getByRole("img")).toHaveCount(0);
	const toggle = missing.getByRole("button", { name: "把 水位 设为关注项" });
	await expect(toggle).toHaveAttribute("aria-pressed", "true");
	await toggle.click();
	await expect.poll(inspectorCharts(page)).toEqual(["total", "level"]);
});
