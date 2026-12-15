// 运行监控页的取消与快捷键：取消确认弹窗、C／R／F 键、命令面板的「当前页面」。

import type { Page } from "@playwright/test";
import { type AssignedTask, ErrorKind } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";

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

test("取消：确认弹窗列出影响，默认焦点在「继续运行」；取消中不显示为运行中；清理期间再次取消即强制终止", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const header = page.getByRole("banner");
	await header.getByRole("button", { name: "取消运行" }).click();

	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	const impact = dialog.getByRole("list", { name: "取消的影响" });
	await expect(impact).toContainText("执行中的 2 个任务先优雅终止");
	await expect(impact).toContainText("verify、probe");
	await expect(impact).toContainText("always 节点照常执行清理");
	await expect(impact).toContainText("cleanup");
	await expect(impact).not.toContainText("0 个");
	// 不用输入运行编号：焦点默认在「继续运行」，误按 Enter 不会取消。
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	await dialog.getByRole("button", { name: "取消运行" }).click();
	await expect(dialog).toBeHidden();

	// 执行中的任务被 Agent 终止后，always 节点开始清理。
	for (let i = 0; i < 2; i++) await agent.nextCancel();
	await agent.cancelled(tasks.verify as AssignedTask);
	await agent.cancelled(tasks.probe as AssignedTask);
	const cleanup = await agent.nextAssign();
	expect(cleanup.nodeId).toBe("cleanup");

	await expect(header.getByTestId("run-status")).toHaveText("取消中");
	await expect(header).not.toContainText("运行中");
	await expect(nodeButton(page, "verify")).toHaveAccessibleName(/已取消/);
	await expect(
		timeline(page).locator('[data-node-row="verify"] [data-segment="cancel"]'),
	).toHaveCount(1);

	await header.getByRole("button", { name: "强制终止" }).click();
	const force = page.getByRole("dialog", { name: /强制终止运行/ });
	await expect(force).toContainText("执行中的 1 个任务立即终止");
	await expect(force).toContainText("cleanup");
	await force.getByRole("button", { name: "强制终止" }).click();
	expect(await agent.nextCancel()).toMatchObject({ taskId: cleanup.taskId, force: true });

	await expect(header.getByTestId("run-status")).toHaveText("已取消");
	await expect(header.getByRole("button", { name: "再次运行" })).toBeVisible();
	await expect(header.getByRole("button", { name: /取消运行|强制终止/ })).toHaveCount(0);
});

test("C 打开取消确认弹窗，默认焦点在「继续运行」；清理期间同一个键是强制终止；运行结束后不再绑定", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const header = page.getByRole("banner");
	await expect(header.getByRole("button", { name: "取消运行" })).toHaveAttribute(
		"title",
		"取消运行（C）",
	);

	await page.keyboard.press("r");
	await expect(page.getByRole("dialog")).toHaveCount(0);

	await page.keyboard.press("c");
	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();

	await page.keyboard.press("c");
	await dialog.getByRole("button", { name: "取消运行" }).click();
	for (let i = 0; i < 2; i++) await agent.nextCancel();
	await agent.cancelled(tasks.verify as AssignedTask);
	await agent.cancelled(tasks.probe as AssignedTask);
	const cleanup = await agent.nextAssign();
	await expect(header.getByTestId("run-status")).toHaveText("取消中");

	await page.keyboard.press("c");
	const force = page.getByRole("dialog", { name: /强制终止运行/ });
	await expect(force.getByRole("button", { name: "继续运行" })).toBeFocused();
	await force.getByRole("button", { name: "强制终止" }).click();
	expect(await agent.nextCancel()).toMatchObject({ taskId: cleanup.taskId, force: true });
	await expect(header.getByTestId("run-status")).toHaveText("已取消");

	await page.keyboard.press("c");
	await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("取消弹窗关闭的退场动画还没结束时再按 C：重新打开，焦点回到「继续运行」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	// 浮层的进出场是 CSS 过渡（POPUP_MOTION），不是关键帧动画，所以拉长的是过渡时长；退场平时只有 100 毫秒，
	// 拉长到按键一定落在退场期间。只拉长退场：过渡中途反向时浏览器按已走完的进度缩短反向的时长，
	// 进场没走完就按 Esc，退场就只剩几十毫秒。
	await page.addStyleTag({
		content:
			'[data-slot="dialog-content"][data-ending-style] { transition-duration: 3s !important; }',
	});

	await page.keyboard.press("c");
	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "取消运行" })).toBeFocused();
	// 等进场的过渡走完再按 Esc，退场才是完整的 3 秒。
	await expect.poll(() => dialog.evaluate((el) => el.getAnimations().length)).toBe(0);
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveAttribute("data-closed", "");

	await page.keyboard.press("c");
	await expect(dialog).toHaveAttribute("data-open", "");
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
});

test("R 在运行结束后打开「再次运行」抽屉，沿用上次的参数", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await failedRun(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const header = page.getByRole("banner");
	await expect(header.getByTestId("run-status")).toHaveText("失败");
	await expect(header.getByRole("button", { name: "再次运行" })).toHaveAttribute(
		"title",
		"再次运行（R）",
	);

	await page.keyboard.press("r");
	const rerun = page.getByRole("dialog", { name: "再次运行 · 日终数据处理" });
	await expect(rerun.getByRole("textbox", { name: /^region/ })).toHaveValue("cn-east");
	await page.keyboard.press("Escape");
	await expect(rerun).toBeHidden();
});

test("F 依次选中失败的节点并切到「尝试」页签，到末尾回到第一个；没有失败的节点时不绑定", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await failedRun(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const scope = panel(page).getByTestId("bp-scope");
	const attemptsTab = panel(page).getByRole("tab", { name: "尝试" });
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");
	await expect(attemptsTab).toHaveAttribute("aria-selected", "false");

	await page.keyboard.press("f");
	await expect(scope).toHaveText("范围：已选中 probe");
	await expect(nodeButton(page, "probe")).toHaveAttribute("aria-pressed", "true");
	await expect(attemptsTab).toHaveAttribute("aria-selected", "true");

	await page.keyboard.press("f");
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");
	await expect(nodeButton(page, "verify")).toHaveAttribute("aria-pressed", "true");

	await nodeButton(page, "fetch").click();
	await page.keyboard.press("f");
	await expect(scope).toHaveText("范围：已选中 verify（第 2 次尝试）");
});

test("没有失败的节点时 F 不起作用", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await page.keyboard.press("f");
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");
	await expect(panel(page).getByRole("tab", { name: "日志" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
});

test("命令面板「当前页面」列出此刻可用的快捷键，选「取消运行」后确认弹窗拿到焦点并一直保持", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	const palette = page.getByRole("dialog", { name: "命令面板" });
	const pageGroup = palette.getByRole("group", { name: "当前页面" });

	await page.keyboard.press("Control+k");
	await expect(palette.getByRole("combobox", { name: "命令" })).toBeFocused();
	await expect(pageGroup.getByRole("option")).toHaveText([
		/^只看 ERROR \/ 恢复级别E$/,
		/^搜索日志\/$/,
		/^取消运行 \/ 强制终止C$/,
	]);
	await expect(pageGroup.getByRole("option").first()).toHaveAttribute("aria-selected", "true");

	await page.keyboard.type("取消");
	await page.keyboard.press("Enter");
	await expect(palette).toBeHidden();
	const dialog = page.getByRole("dialog", { name: /取消运行/ });
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	// biome-ignore lint/plugin/e2e-fixed-wait: 断言的是没有发生的事：命令面板已经关闭，之后焦点也没有被抢走
	await page.waitForTimeout(500);
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();

	await dragZoom(page, 0.1, 0.5);
	await page.keyboard.press("Control+k");
	await expect(pageGroup.getByRole("option")).toHaveText([
		/^只看 ERROR \/ 恢复级别E$/,
		/^回到实时 \/ 重置时间范围L$/,
		/^搜索日志\/$/,
		/^取消运行 \/ 强制终止C$/,
	]);
	await page.keyboard.type("实时");
	await page.keyboard.press("Enter");
	await expect(timeline(page).getByText("实时跟随")).toBeVisible();
	await expect(timeline(page).getByTestId("zoom-range")).toHaveCount(0);
});

test("命令面板「当前页面」：已结束的失败运行是下一个失败的节点、只看 ERROR、再次运行", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await failedRun(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "命令面板" });
	const pageGroup = palette.getByRole("group", { name: "当前页面" });
	await expect(pageGroup.getByRole("option")).toHaveText([
		/^下一个失败的节点F$/,
		/^只看 ERROR \/ 恢复级别E$/,
		/^缩放到所选节点Z$/,
		/^搜索日志\/$/,
		/^再次运行R$/,
	]);

	await pageGroup.getByRole("option", { name: /下一个失败的节点/ }).click();
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：已选中 probe");
	await expect(panel(page).getByRole("tab", { name: "尝试" })).toHaveAttribute(
		"aria-selected",
		"true",
	);

	await page.keyboard.press("Control+k");
	await pageGroup.getByRole("option", { name: /再次运行/ }).click();
	const rerun = page.getByRole("dialog", { name: "再次运行 · 日终数据处理" });
	await expect(rerun).toBeVisible();
	// 命令面板关闭之后才归还焦点：等它从页面上消失，再看焦点有没有留在新弹窗里。
	await expect(palette).toBeHidden();
	await expect.poll(() => rerun.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});
