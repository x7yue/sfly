import type { Page } from "@playwright/test";
import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { annotationFrame } from "./annotation-support";
import {
	dock,
	inspector,
	modes,
	nodeCard,
	revealNodes,
	switchMode,
	withoutFollow,
	zoomPastLod,
} from "./editor-support";
import { expect, test } from "./fixtures";
import {
	MONITOR_SCENARIO,
	openMonitor,
	runningScenario,
	setMonitorSecret,
} from "./monitor-scenario";
import {
	box,
	createScenario,
	expectFocusVisible,
	publishPackage,
	screenPixel,
	triggerRun,
} from "./support";

// 编排画布的「运行状态」模式：节点叠加运行状态，检查器给出运行摘要与监控页入口。

const edge = (page: Page, from: string, to: string) =>
	page.locator(`[data-edge="chain:${from}->${to}"]`);

test("切换到运行状态：叠加最近一次运行的节点状态，进入执行中节点的连线为 live；检查器显示运行摘要，不显示日志与尝试详情；E / R 切换", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId, agent, tasks } = await runningScenario(
		controlPlane,
		connectAgent,
		clock,
	);
	await withoutFollow(page);
	await page.goto(`/orchestrations/${scenarioId}`);
	await expect(nodeCard(page, "verify")).toBeVisible();
	await expect(nodeCard(page, "verify")).not.toHaveAttribute("data-run");

	// 运行查看走 R 快捷键（只读分段是查看已保存版本，不带运行状态）。
	await switchMode(page, "run");
	await zoomPastLod(page);
	await expect(modes(page).getByRole("button", { name: /只读/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page.getByTestId("canvas-run")).toContainText(runId.slice(0, 8));
	await expect(nodeCard(page, "fetch")).toHaveAttribute("data-run", "done");
	await expect(nodeCard(page, "fetch")).toContainText("成功");
	// 读屏名称接上状态和卡片右侧的数字（这里是耗时）。
	await expect(nodeCard(page, "fetch")).toHaveAccessibleName(
		/^节点 fetch，HTTP 检查 成功 [\d.]+m?s$/,
	);
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "running");
	await expect(nodeCard(page, "verify")).toContainText("执行中");
	// 第 2 次尝试的重试是节点的事，不让主指标变成异常（#807），卡片上也不写关注项（#819）：名称只接状态和卡片右侧的数字。
	await expect(nodeCard(page, "verify")).toHaveAccessibleName(
		/^节点 verify，.+ 执行中 [\d/dhms. ]+$/,
	);
	await expect(nodeCard(page, "cleanup")).toHaveAttribute("data-run", "pending");
	await expect(edge(page, "spawn", "verify")).toHaveAttribute("data-run", "live");
	// 线路图：两端都已完成的路段是「走过的」，执行中节点后面的还没走到。
	await expect(edge(page, "fetch", "spawn")).toHaveAttribute("data-run", "travelled");
	await expect(edge(page, "verify", "cleanup")).toHaveAttribute("data-run", "ahead");
	// 子流程区域标题显示实例状态。
	await expect(page.getByRole("region", { name: "子流程 sub" })).toContainText("运行中");
	// 运行状态下只读：没有保存按钮。
	await expect(page.getByRole("button", { name: /保存/ })).toHaveCount(0);
	await expect(page.getByRole("link", { name: "打开运行监控" })).toHaveAttribute(
		"href",
		`/p/default/runs/${runId}`,
	);

	await revealNodes(page, [nodeCard(page, "fetch")]);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	await expect(panel.getByRole("heading", { level: 2 })).toBeVisible();
	await expect(panel.getByTestId("run-summary")).toContainText(`${runId.slice(0, 8)} · v1`);
	await expect(panel.getByTestId("run-summary")).toContainText("agent-a");
	await expect(panel.getByTestId("run-summary")).toContainText("4.0s");
	await expect(panel.getByTestId("run-attempts")).toHaveText("1");
	await expect(panel).toContainText("日志和每次尝试在运行监控详情里");
	await expect(panel.getByRole("tab")).toHaveCount(0);

	// 实时更新：verify 第 2 次失败后，卡片与检查器显示失败与错误摘要（不显示堆栈）。
	await revealNodes(page, [nodeCard(page, "verify")]);
	await nodeCard(page, "verify").click();
	await expect(panel.getByTestId("run-attempts")).toHaveText("2");
	await agent.fail(
		tasks.verify as AssignedTask,
		"AssertionError: 还是漏拦\n\nTraceback: stack",
		undefined,
		undefined,
		"monitor_demo.verify 第 42 行",
	);
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "failed");
	await expect(panel.getByRole("alert")).toContainText("AssertionError: 还是漏拦");
	// 失败原因下面写出错的位置（节点代码里的那一行，#471）。
	await expect(panel.getByTestId("run-error-location")).toHaveText(
		"出错位置：monitor_demo.verify 第 42 行",
	);
	await expect(panel).not.toContainText("Traceback");
	await expect(edge(page, "spawn", "verify")).toHaveAttribute("data-run", "failed");

	// E 回到编辑模式，R 再切回来。
	await switchMode(page, "edit");
	await expect(nodeCard(page, "verify")).not.toHaveAttribute("data-run");
	await expect(page.getByRole("button", { name: /保存/ })).toBeVisible();
	await switchMode(page, "run");
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "failed");
});

test("选中节点：卡片外隔开一圈中性描边，执行中节点的青色描边不变；强制颜色下是隔开的系统高亮色轮廓，不画在卡片里面", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId, runId } = await runningScenario(controlPlane, connectAgent, clock);
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	const verify = nodeCard(page, "verify");
	await expect(verify).toHaveAttribute("data-run", "running");
	// 卡片的描边从 border 过渡到状态色（BaseNode 的 transition，200ms，SPEC 6.2 的 --dur-base）：等过渡走完再量，
	// 不然量到的是中间色（#1399：新的状态色是 oklch / color-mix，过渡中间值和终点差得出不同颜色）。
	await expect.poll(() => verify.evaluate((el) => el.getAnimations().length)).toBe(0);
	const look = () =>
		verify.evaluate((el) => {
			const style = getComputedStyle(el);
			return {
				border: style.borderTopColor,
				shadow: style.boxShadow,
				outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset],
			};
		});
	const canvas = await page
		.locator("[data-canvas-region]")
		.evaluate((el) => getComputedStyle(el).backgroundColor);
	const unselected = await look();
	expect(unselected.shadow).toBe("none");

	// 先垫 3px 画布底色，外面再画 2px 选中描边（--accent 是 #FAFAFA）；卡片自己的状态描边没有被选中盖掉。
	await verify.click();
	await expect(verify).toHaveAttribute("aria-pressed", "true");
	await page.mouse.move(0, 0);
	const rings = `${canvas} 0px 0px 0px 3px, rgb(250, 250, 250) 0px 0px 0px 5px`;
	await expect.poll(async () => (await look()).shadow.endsWith(rings)).toBe(true);
	const selected = await look();
	expect(selected.border).toBe(unselected.border);
	expect(selected.border).not.toBe("rgb(250, 250, 250)");
	expect(selected.outline).toEqual(unselected.outline);

	// 强制颜色模式没有 box-shadow：选中的卡片换成隔开一圈的 Highlight 轮廓，画在卡片外面；没选中的没有。
	await page.emulateMedia({ forcedColors: "active" });
	await expect(verify).toHaveCSS("outline-style", "solid");
	await expect(verify).toHaveCSS("outline-width", "3px");
	await expect(verify).toHaveCSS("outline-offset", "3px");
	const fetch = nodeCard(page, "fetch");
	await expect(fetch).toHaveAttribute("aria-pressed", "false");
	await expect(fetch).toHaveCSS("outline-style", "none");
});

test("节点被滚进视野时画布不会被滚开：先把节点滚到顶端（浏览器聚焦、测试工具点击前都会这样做），点节点的中心仍然选中它", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId, runId } = await runningScenario(controlPlane, connectAgent, clock);
	// 关掉跟随执行：镜头不动，量出来的中心点就是点击时节点的位置。
	await page.addInitScript(() => localStorage.setItem("sfly.canvas.follow", "0"));
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "running");
	// 画布外层能被滚开的话，这一步会把它滚开，xyflow 随后滚回去，按滚开时算的中心点就点到了空白画布上。
	const center = await nodeCard(page, "verify").evaluate((el) => {
		el.scrollIntoView({ block: "start", inline: "start" });
		const rect = el.getBoundingClientRect();
		return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
	});
	await page.mouse.click(center.x, center.y);
	await expect(nodeCard(page, "verify")).toHaveAttribute("aria-pressed", "true");
	await expect(inspector(page).getByTestId("run-summary")).toContainText("agent-a");
});

test("运行状态下 Enter 把焦点移到检查器、Esc 回到画布上的节点，焦点环都可见", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	await withoutFollow(page);
	await page.goto(`/orchestrations/${scenarioId}`);
	await switchMode(page, "run");
	await expect(nodeCard(page, "fetch")).toHaveAttribute("data-run", "done");
	await nodeCard(page, "fetch").click();

	await page.keyboard.press("Enter");
	await expectFocusVisible(inspector(page));
	await page.keyboard.press("Escape");
	await expectFocusVisible(nodeCard(page, "fetch"));
});

test("从监控页「在画布中打开」带入该运行（不是最近一次），「在运行监控详情里打开」跳转后定位到该节点", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	// 再触发一次：最近一次运行变成新的这一次（fetch 还在排队）。
	const latest = await triggerRun(controlPlane, scenarioId);
	await withoutFollow(page);
	await openMonitor(page, clock, runId);

	await page.getByRole("banner").getByRole("link", { name: "在画布中打开" }).click();
	await expect(page).toHaveURL(`/p/default/orchestrations/${scenarioId}?run=${runId}`);
	await expect(modes(page).getByRole("button", { name: /只读/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page.getByTestId("canvas-run")).toContainText(runId.slice(0, 8));
	await expect(page.getByTestId("canvas-run")).not.toContainText(latest.slice(0, 8));
	await expect(nodeCard(page, "fetch")).toHaveAttribute("data-run", "done");

	await nodeCard(page, "fetch").click();
	await inspector(page).getByRole("link", { name: "在运行监控详情里打开 fetch" }).click();
	await expect(page).toHaveURL(`/p/default/runs/${runId}?view=detail&node=fetch`);
	await expect(page.locator('[data-node-row="fetch"] button')).toHaveAttribute(
		"aria-pressed",
		"true",
	);
});

test("画布的运行状态与运行监控之间的入口有定向的页面过渡，运行状态标签在两页之间移动；减少动效时直接切换", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	type Recorded = { vt: (string[] | null)[] };
	const transitions = () => page.evaluate(() => (window as unknown as Recorded).vt.splice(0));
	const pill = (testId: string) => page.getByTestId(testId).locator("[data-status]").first();

	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(pill("canvas-run")).toHaveCSS("view-transition-name", "run-state");
	await page.evaluate(() => {
		const w = window as unknown as Recorded;
		w.vt = [];
		const start = document.startViewTransition.bind(document);
		document.startViewTransition = ((options?: { types?: string[] }) => {
			w.vt.push(options?.types ?? null);
			return start(options as never);
		}) as typeof document.startViewTransition;
	});

	await page.getByRole("link", { name: "打开运行监控" }).click();
	await expect(page).toHaveURL(`/p/default/runs/${runId}?view=overview`);
	await expect(pill("run-status")).toHaveCSS("view-transition-name", "run-state");
	expect(await transitions()).toEqual([["to-monitor"]]);

	await page.getByRole("banner").getByRole("link", { name: "在画布中打开" }).click();
	await expect(page).toHaveURL(`/p/default/orchestrations/${scenarioId}?run=${runId}`);
	await expect(page.getByTestId("canvas-run")).toContainText(runId.slice(0, 8));
	expect(await transitions()).toEqual([["to-canvas"]]);

	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.getByRole("link", { name: "打开运行监控" }).click();
	await expect(page).toHaveURL(`/p/default/runs/${runId}?view=overview`);
	expect(await transitions()).toEqual([]);
});

test("场景还没有运行过：运行状态模式给出提示，节点不叠加状态", async ({ page, controlPlane }) => {
	await publishPackage(controlPlane);
	await setMonitorSecret(controlPlane);
	const scenarioId = await createScenario(controlPlane, "空场景", MONITOR_SCENARIO);
	await page.goto(`/orchestrations/${scenarioId}`);
	await expect(nodeCard(page, "fetch")).toBeVisible();
	await switchMode(page, "run");
	await expect(page.getByTestId("canvas-run")).toHaveText("还没有运行");
	await expect(nodeCard(page, "fetch")).not.toHaveAttribute("data-run");
	await expect(inspector(page)).toContainText("这个场景还没有运行过");
});

/**
 * 计算样式里的颜色（rgb()、color(srgb …)、oklch() 都有）在页面里画到 1×1 的画布上，读出 sRGB 分量（0–255）：
 * 注释框的颜色是 OKLCH 写的，计算样式里也是 oklch()。
 */
const toSrgb = (page: Page, colors: string[]) =>
	page.evaluate(
		(list) =>
			list.map((color) => {
				const ctx = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
				ctx.fillStyle = color;
				ctx.fillRect(0, 0, 1, 1);
				return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
			}),
		colors,
	);
const luminance = (rgb: number[]) => {
	const [r = 0, g = 0, b = 0] = rgb.map((v) => {
		const c = v / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (fg: number[], bg: number[]) => {
	const [a, b] = [luminance(fg), luminance(bg)];
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

test("注释框里已完成的站只留轮廓、辅助文字不低于 4.5:1；看全图时失败的站点灯是实心红，站外一行写标题和原因", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	// 绿色注释框：下沉后的卡片底比平常亮，是六种颜色里辅助文字对比度最低的。
	const { runId, scenarioId, agent, tasks } = await runningScenario(
		controlPlane,
		connectAgent,
		clock,
		{
			...MONITOR_SCENARIO,
			annotations: [
				{ id: "annotation_1", title: "取数", color: "green", nodes: ["fetch"], subflows: [] },
				// 框住子流程：区域画在注释框的底板上，走完的子流程入口贴着「底板叠上区域的淡紫」。
				{ id: "annotation_2", title: "子流程", color: "green", nodes: [], subflows: ["sub"] },
			],
		},
	);
	await withoutFollow(page);
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	const fetch = nodeCard(page, "fetch");
	await expect(fetch).toHaveAttribute("data-run", "done");
	await expect(fetch).toHaveAttribute("data-ground", "green");
	// 走完的卡片描边从 border 过渡到下沉后的灰描边（BaseNode 的 transition，200ms）：等过渡走完再量，
	// 不然量到的是中间色，对比度在 1.5–1.6 之间跳（#1399）。
	await expect.poll(() => fetch.evaluate((el) => el.getAnimations().length)).toBe(0);
	const styles = await fetch.evaluate((el) => [
		getComputedStyle(el.querySelector("[data-node-figure]") as Element).color,
		getComputedStyle(el).backgroundColor,
		getComputedStyle(el).borderTopColor,
	]);
	const panelStyle = await annotationFrame(page, "annotation_1").evaluate(
		(el) => getComputedStyle(el).backgroundColor,
	);
	const [figure = [], card = [], outline = [], panel = []] = await toSrgb(page, [
		...styles,
		panelStyle,
	]);
	expect(contrast(figure, card)).toBeGreaterThanOrEqual(4.5);
	// 走完的站只留轮廓：底色就是注释框的底板，靠一圈灰描边和底板分开。
	expect(card).toEqual(panel);
	expect(contrast(outline, panel)).toBeGreaterThanOrEqual(1.6);
	// 框里的子流程：走完的卡片和旁边的区域画出来是同一个颜色，不会挖出一块暗洞。
	const sub = nodeCard(page, "sub");
	await expect(sub).toHaveAttribute("data-run", "done");
	await expect(sub).toHaveAttribute("data-ground-subflow", "true");
	await page.mouse.move(5, 5);
	const subBox = await box(sub);
	// 卡片里靠右、两行字和端口之外的一点；卡片正上方、子流程标题行下面的一点（左侧中点有调度连线进来，避开）。
	const [inside, beside] = [
		await screenPixel(page, { x: subBox.x + subBox.width - 8, y: subBox.y + subBox.height / 2 }),
		await screenPixel(page, { x: subBox.x + subBox.width / 2, y: subBox.y - 6 }),
	];
	expect(Math.max(...inside.map((c, i) => Math.abs(c - (beside[i] ?? 0))))).toBeLessThanOrEqual(2);

	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 还是漏拦");
	const verify = nodeCard(page, "verify");
	await expect(verify).toHaveAttribute("data-run", "failed");
	// 失败原因去掉开头的异常类名，全文在悬停提示里。
	await expect(verify).toContainText("还是漏拦");
	await expect(verify).not.toContainText("AssertionError");
	await expect(verify.getByTitle("AssertionError: 还是漏拦").first()).toBeAttached();
	const overview = verify.locator("[data-node-overview]");
	for (let i = 0; i < 12; i++) await dock(page).getByRole("button", { name: "缩小" }).click();
	await expect(page.getByRole("status", { name: "缩放比例" })).toHaveText("30%");
	// 看全图：站外一行写上标题和失败原因。
	await expect(overview).toBeVisible();
	const name = await verify.locator("[data-slot=base-node-title]").textContent();
	await expect(overview).toHaveText(`${name} 还是漏拦`);
	const lamp = verify.locator("[data-lamp]");
	await expect
		.poll(() =>
			lamp.evaluate((el) => {
				const probe = document.createElement("span");
				probe.style.backgroundColor = "var(--danger)";
				document.body.append(probe);
				const danger = getComputedStyle(probe).backgroundColor;
				probe.remove();
				return getComputedStyle(el).backgroundColor === danger;
			}),
		)
		.toBe(true);
	// 放大到 65% 以上：卡片第二行写得下原因，站外一行收起。
	const zoom = page.getByRole("status", { name: "缩放比例" });
	const percent = async () => Number.parseInt((await zoom.textContent()) ?? "0", 10);
	for (let i = 0; i < 20 && (await percent()) < 70; i++)
		await dock(page).getByRole("button", { name: "放大" }).click();
	await expect(overview).toBeHidden();
});
