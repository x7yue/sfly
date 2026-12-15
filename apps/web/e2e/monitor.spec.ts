// 运行监控页（原型 #/monitor/:runId）：顶栏、链路时间线、拖选缩放、点选与键盘、节点进度、面板高度。

import type { Page } from "@playwright/test";
import { type AssignedTask, ErrorKind } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";
import {
	createScenario,
	expectFocusVisible,
	publishPackage,
	scenarioUsing,
	triggerRun,
} from "./support";

const timeline = (page: Page) => page.getByRole("region", { name: "链路时间线" });

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });

const nodeButton = (page: Page, id: string) =>
	timeline(page).locator(`[data-node-row="${id}"] button`);

/** 在时间线的 fetch 行上拖选轨道宽度的 from 到 to（0 到 1）：缩放时间范围。 */
async function dragZoom(page: Page, from: number, to: number) {
	const track = await timeline(page).locator('[data-node-row="fetch"] > div').boundingBox();
	if (!track) throw new Error("没有轨道");
	const y = track.y + track.height / 2;
	await page.mouse.move(track.x + track.width * from, y);
	await page.mouse.down();
	await page.mouse.move(track.x + track.width * ((from + to) / 2), y, { steps: 5 });
	await expect(timeline(page).locator("[data-brush]")).toBeVisible();
	await page.mouse.move(track.x + track.width * to, y, { steps: 5 });
	await page.mouse.up();
}

/** 运行结束：probe 与 verify 都失败（两个失败的节点，主链在前、子流程在后），cleanup 成功。 */
async function failedRun(...scenarioArgs: Parameters<typeof runningScenario>) {
	const [controlPlane, connectAgent, clock] = scenarioArgs;
	const running = await runningScenario(controlPlane, connectAgent, clock);
	const { agent, tasks } = running;
	await agent.fail(tasks.probe as AssignedTask, "TimeoutError: probe 超时", ErrorKind.NODE_ERROR);
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 仍然漏拦", ErrorKind.NODE_ERROR);
	const cleanup = await agent.nextAssign();
	clock.advance(1000);
	await agent.succeed(cleanup);
	return running;
}

test("顶栏：场景名、版本、触发人、已运行时长、各链状态；运行中只有取消", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);

	const header = page.getByRole("banner");
	await expect(header.getByRole("heading", { name: /日终数据处理/ })).toContainText("v1");
	await expect(header).toContainText("tester 触发");
	await expect(header.getByTestId("run-elapsed")).toHaveText("已运行 14s");
	await expect(header.getByRole("list", { name: "各链状态" }).getByRole("listitem")).toHaveCount(2);
	await expect(header.getByRole("button", { name: "取消运行" })).toBeVisible();
	// 运行进行中的取消按钮是中性样式，危险强调留在确认弹窗里。
	await expect(header.getByRole("button", { name: "取消运行" })).toHaveAttribute(
		"data-variant",
		"default",
	);
	await expect(header.getByRole("button", { name: "再次运行" })).toHaveCount(0);
	await expect(header.getByRole("link", { name: "在画布中打开" })).toHaveAttribute(
		"href",
		/\/orchestrations\//,
	);
});

test("链路时间线：链汇总与节点行，排队、执行、失败尝试分段；子流程实例跟在派发它的链后面；悬停竖线", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tl = timeline(page);

	await expect(tl).toContainText("2 条链 · 7 个节点");
	const rows = tl.locator("[data-chain-row], [data-node-row]");
	await expect(rows).toHaveCount(9);
	// 主链 5 个节点，然后是子流程实例（由 spawn 派发）和它的 2 个节点。
	const order = await rows.evaluateAll((els) =>
		els.map((el) => (el as HTMLElement).dataset.nodeRow ?? "chain"),
	);
	expect(order).toEqual([
		"chain",
		"entry",
		"fetch",
		"spawn",
		"verify",
		"cleanup",
		"chain",
		"sub",
		"probe",
	]);
	await expect(tl.locator("[data-chain-row]").nth(1)).toContainText("← spawn");
	await expect(tl.locator("[data-dispatch-line]")).toHaveCount(1);

	// 节点 ID 完整显示。
	await expect(nodeButton(page, "cleanup")).toContainText("cleanup");
	await expect(nodeButton(page, "cleanup")).toContainText("always");
	await expect(nodeButton(page, "verify")).toContainText("×2");

	const fetchRow = tl.locator('[data-node-row="fetch"]');
	await expect(fetchRow.locator("[data-segment]")).toHaveCount(2);
	await expect(fetchRow.locator('[data-segment="queue"]')).toHaveCount(1);
	await expect(fetchRow.locator('[data-segment="ok"]')).toHaveCount(1);
	const verifyRow = tl.locator('[data-node-row="verify"]');
	await expect(verifyRow.locator('[data-segment="fail"]')).toHaveCount(1);
	await expect(verifyRow.locator('[data-segment="run"]')).toHaveCount(1);
	await expect(tl.locator('[data-node-row="cleanup"] [data-segment]')).toHaveCount(0);
	await expect(nodeButton(page, "cleanup")).toHaveAccessibleName(/待执行/);

	// 悬停：轨道上出现竖线，移到标签列上消失。
	const track = await fetchRow.locator("div").last().boundingBox();
	if (!track) throw new Error("没有轨道");
	await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
	await expect(tl.locator("[data-hover-line]")).toBeVisible();
	await page.mouse.move(track.x - 100, track.y + track.height / 2);
	await expect(tl.locator("[data-hover-line]")).toHaveCount(0);

	// 汇总：只剩链行；点一条链只展开它。
	await tl.getByRole("button", { name: "汇总" }).click();
	await expect(tl.locator("[data-node-row]")).toHaveCount(0);
	await tl.getByRole("button", { name: / sub ← spawn / }).click();
	await expect(tl.locator("[data-node-row]")).toHaveCount(2);
	await page.keyboard.press("t");
	await expect(tl.locator("[data-node-row]")).toHaveCount(0);
});

test("拖选缩放：缩放后暂停实时跟随并显示「回到实时」，回到实时后恢复", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tl = timeline(page);
	await expect(tl.getByText("实时跟随")).toBeVisible();
	const ticksBefore = await tl.locator("[data-axis-track] span").allTextContents();

	await dragZoom(page, 0.1, 0.5);

	await expect(tl.getByRole("button", { name: "回到实时" })).toBeVisible();
	await expect(tl.getByText("实时跟随")).toHaveCount(0);
	// 运行开始于 08:00:00（东八区），已运行 14 秒、时间轴取 20 秒：拖选 10%–50% 即 08:00:02 – 08:00:10。
	await expect(tl.getByTestId("zoom-range")).toHaveText("08:00:02 – 08:00:10");
	expect(await tl.locator("[data-axis-track] span").allTextContents()).not.toEqual(ticksBefore);

	await tl.getByRole("button", { name: "回到实时" }).click();
	await expect(tl.getByText("实时跟随")).toBeVisible();
	await expect(tl.getByTestId("zoom-range")).toHaveCount(0);
});

test("节点失败带出错位置：图表工作区的节点摘要和尝试页签都写在失败原因下面，没有位置的失败不多出一行（#471）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	// verify 第 1 次失败（没有位置），第 2 次失败带位置。
	await agent.fail(
		tasks.verify as AssignedTask,
		"AssertionError: 还是漏拦",
		undefined,
		undefined,
		"monitor_demo.verify 第 42 行",
	);
	await agent.sync();

	await openMonitor(page, clock, runId, "verify", "attempts");

	const location = "出错位置：monitor_demo.verify 第 42 行";
	await expect(page.getByTestId("node-summary").getByTestId("node-error-location")).toHaveText(
		location,
	);
	const first = panel(page).getByRole("article", { name: "verify 第 1 次尝试" });
	const second = panel(page).getByRole("article", { name: "verify 第 2 次尝试" });
	await expect(second.getByTestId("attempt-error-location")).toHaveText(location);
	await expect(first).toContainText("节点错误");
	await expect(first.getByTestId("attempt-error-location")).toHaveCount(0);
});

test("点选节点：时间线行高亮，底部面板切换到该节点；尝试页签显示错误类型与堆栈", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const scope = panel(page).getByTestId("bp-scope");
	await expect(timeline(page).locator("[data-node-row] button[aria-pressed=true]")).toHaveCount(0);
	await expect(scope).toHaveText("范围：全部节点");

	await nodeButton(page, "fetch").click();
	await expect(nodeButton(page, "fetch")).toHaveAttribute("aria-pressed", "true");
	await expect(timeline(page).locator('[data-node-row="fetch"]')).toHaveAttribute(
		"data-selected",
		"true",
	);
	await expect(nodeButton(page, "verify")).toHaveAttribute("aria-pressed", "false");
	await expect(scope).toHaveText("范围：已选中 fetch");

	// 点时间线上的区段也能选中。
	const seg = timeline(page).locator('[data-node-row="verify"] [data-segment="fail"]');
	await seg.click();
	await expect(nodeButton(page, "verify")).toHaveAttribute("aria-pressed", "true");
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");

	await panel(page).getByRole("tab", { name: "尝试" }).click();
	const first = panel(page).getByRole("article", { name: "verify 第 1 次尝试" });
	await expect(first).toContainText("失败");
	await expect(first).toContainText("节点错误");
	await expect(first).toContainText("node_error");
	await expect(first).toContainText("AssertionError: 漏拦 3 笔");
	await expect(first.locator("pre")).toContainText('File "verify.py", line 42');
	await expect(first).toContainText("agent-a");
	await expect(panel(page).getByRole("article", { name: "verify 第 2 次尝试" })).toContainText(
		"执行中",
	);

	// 已解析的输入里，引用 secret 参数的值打码。
	await nodeButton(page, "fetch").click();
	await panel(page).getByRole("tab", { name: "输入输出" }).click();
	const io = panel(page).getByRole("tabpanel");
	await expect(io).toContainText('"url": "https://example.test/cn-east"');
	await expect(io).toContainText('"token": "••••••"');
	await expect(io).not.toContainText("s3cr3t-token");
	await expect(io).toContainText('"status": 200');
});

test("时间线的键盘与读屏：链与节点是嵌套列表；有重试的节点一行只有一个停靠点，每次尝试写在说明里", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tl = timeline(page);
	await expect(tl).toMatchAriaSnapshot(`
		- list:
		  - listitem:
		    - button /主链/
		    - list:
		      - listitem:
		        - button /^entry /
		      - listitem:
		        - button /^fetch /
		      - listitem:
		        - button /^spawn /
		      - listitem:
		        - button /^verify /
		      - listitem:
		        - button /^cleanup /
		  - listitem:
		    - button / sub ← spawn /
	`);

	// runningScenario 里 verify 失败过一次、正在重试：轨道上有两段。
	await expect(tl.locator('[data-node-row="verify"] [data-segment]')).not.toHaveCount(0);
	await expect(nodeButton(page, "verify")).toHaveAccessibleDescription(
		// 先写总耗时和它的构成（#655），再写每次尝试。
		/^总耗时 \S+（[^）]+）：[^；]+；第 1 次尝试：失败的尝试 \S+；第 2 次尝试：执行中 \S+$/,
	);
	await nodeButton(page, "spawn").focus();
	await page.keyboard.press("Tab");
	await expectFocusVisible(nodeButton(page, "verify"));
	await page.keyboard.press("Tab");
	await expect(nodeButton(page, "cleanup")).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Enter");
	await expect(nodeButton(page, "verify")).toHaveAttribute("aria-pressed", "true");
});

test("取消选中：范围标签上的 × 与 Esc 都回到全部节点；弹窗打开时的 Esc 只关闭弹窗", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const scope = panel(page).getByTestId("bp-scope");
	const pressed = timeline(page).locator('[data-node-row] button[aria-pressed="true"]');
	const clear = panel(page).getByRole("button", { name: /^清除范围/ });

	await expect(scope).toHaveText("范围：全部节点");
	await expect(clear).toHaveCount(0);

	await nodeButton(page, "fetch").click();
	await expect(scope).toHaveText("范围：已选中 fetch");
	await expect(clear).toHaveAccessibleName("清除范围，不再只看 fetch");
	await clear.click();
	await expect(scope).toHaveText("范围：全部节点");
	await expect(pressed).toHaveCount(0);

	await nodeButton(page, "verify").click();
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");
	await page.keyboard.press("Escape");
	await expect(scope).toHaveText("范围：全部节点");
	await expect(pressed).toHaveCount(0);

	await nodeButton(page, "verify").click();
	await page.getByRole("banner").getByRole("button", { name: "取消运行" }).click();
	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");
	await page.keyboard.press("Escape");
	await expect(scope).toHaveText("范围：全部节点");
});

test("时间线行标签在耗时旁显示节点的进度，没有进度的节点不显示，进度实时更新", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	agent.progress(tasks.probe as AssignedTask, 308, 3000);
	agent.progress(tasks.verify as AssignedTask, 12);
	await agent.sync();
	await openMonitor(page, clock, runId);
	const progress = (id: string) =>
		timeline(page).locator(`[data-node-row="${id}"] [data-progress]`);

	await expect(progress("probe")).toHaveText("308/3000");
	await expect(progress("verify")).toHaveText("12");
	await expect(progress("fetch")).toHaveCount(0);
	await expect(nodeButton(page, "probe")).toHaveAccessibleName(/进度 308\/3000$/);
	await expect(nodeButton(page, "fetch")).not.toHaveAccessibleName(/进度/);

	agent.progress(tasks.probe as AssignedTask, 400, 3000);
	await expect(progress("probe")).toHaveText("400/3000");
});

test("已结束的短运行按实际时长定轴：运行占满轨道，刻度细到 0.1 秒", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane);
	const scenarioId = await createScenario(controlPlane, "冒烟", scenarioUsing("agent-a"));
	const runId = await triggerRun(controlPlane, scenarioId);
	const ping = await agent.nextAssign();
	clock.advance(436);
	await agent.succeed(ping);

	await openMonitor(page, clock, runId);
	const tl = timeline(page);
	await expect(page.getByRole("banner").getByTestId("run-status")).toHaveText("成功");
	const track = await tl.locator("[data-axis-track]").boundingBox();
	const segment = await tl.locator('[data-node-row="ping"] [data-segment="ok"]').boundingBox();
	if (!track || !segment) throw new Error("没有轨道或区段");
	// 436ms 的运行 + 8% 空白：占轨道的 92% 左右，而不是 10 秒轴上的 4%。
	expect(segment.width / track.width).toBeGreaterThan(0.85);
	expect(segment.width / track.width).toBeLessThan(0.97);
	await expect(tl.locator("[data-axis-track] span")).toHaveText([
		"+0s",
		"+0.1s",
		"+0.2s",
		"+0.3s",
		"+0.4s",
	]);
});

test("时间线下沿与底部面板上沿可以拖动调整高度，双击恢复默认", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const bp = panel(page);
	// 打开时合并日志里有 fetch 的日志，面板是展开的；选中还没开始的 cleanup 就没有日志可看，面板自动收起。
	await expect(bp.getByRole("button", { name: "收起" })).toBeVisible();
	await nodeButton(page, "cleanup").click();
	// 拖动后展开，双击恢复默认（又自动收起）。
	await expect(bp.getByRole("button", { name: "展开" })).toBeVisible();
	const before = (await bp.boundingBox())?.height ?? 0;
	const handle = page.getByRole("separator", { name: "调整底部面板高度" });
	// 默认高度也有值：读屏读到的是量出来的高度，上限是窗口高度（900）的 70%。
	await expect(handle).toHaveAttribute("aria-valuemax", "630");
	expect(Math.abs(Number(await handle.getAttribute("aria-valuenow")) - before)).toBeLessThanOrEqual(
		2,
	);
	const box = await handle.boundingBox();
	if (!box) throw new Error("没有拖动条");
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2, box.y - 80, { steps: 4 });
	await page.mouse.up();
	await expect.poll(async () => (await bp.boundingBox())?.height).toBeCloseTo(before + 80, -1);
	await handle.dblclick();
	await expect.poll(async () => (await bp.boundingBox())?.height).toBeCloseTo(before, 0);

	const tlHandle = page.getByRole("separator", { name: "调整时间线高度" });
	const tlBox = await tlHandle.boundingBox();
	if (!tlBox) throw new Error("没有拖动条");
	const tlBefore = (await timeline(page).boundingBox())?.height ?? 0;
	await page.mouse.move(tlBox.x + tlBox.width / 2, tlBox.y + tlBox.height / 2);
	await page.mouse.down();
	await page.mouse.move(tlBox.x + tlBox.width / 2, tlBox.y + 60, { steps: 4 });
	await page.mouse.up();
	await expect
		.poll(async () => (await timeline(page).boundingBox())?.height)
		.toBeGreaterThan(tlBefore + 40);
	await tlHandle.dblclick();
	await expect
		.poll(async () => (await timeline(page).boundingBox())?.height)
		.toBeCloseTo(tlBefore, 0);
});

test("L 回到实时（运行中）或重置时间范围（已结束）；没有缩放时不绑定", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tl = timeline(page);
	await page.keyboard.press("l");
	await expect(tl.getByText("实时跟随")).toBeVisible();

	await dragZoom(page, 0.1, 0.5);
	await expect(tl.getByTestId("zoom-range")).toBeVisible();
	await expect(tl.getByRole("button", { name: "回到实时" })).toHaveAttribute(
		"title",
		"回到实时（L）",
	);
	await page.keyboard.press("l");
	await expect(tl.getByText("实时跟随")).toBeVisible();
	await expect(tl.getByTestId("zoom-range")).toHaveCount(0);
});

test("L 在已结束的运行里重置时间范围", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId } = await failedRun(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const tl = timeline(page);
	await dragZoom(page, 0.1, 0.5);
	await expect(tl.getByRole("button", { name: "重置时间范围" })).toHaveAttribute(
		"title",
		"重置时间范围（L）",
	);
	await page.keyboard.press("l");
	await expect(tl.getByTestId("zoom-range")).toHaveCount(0);
	await expect(tl.getByRole("button", { name: "重置时间范围" })).toHaveCount(0);
});
