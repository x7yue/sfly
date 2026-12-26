import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";

// 底部面板的「动作」「输入输出」「产物」只对一个节点有意义（#1060）：没选中节点时不可点，悬停、聚焦写明原因；
// 停在其中一个时取消选中，回到「日志」。

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });
const tab = (page: Page, name: string) => panel(page).getByRole("tab", { name, exact: true });
const tooltip = (page: Page) => page.locator('[data-slot="tooltip-content"]:not([data-closed])');
const timeline = (page: Page) => page.getByRole("region", { name: "链路时间线" });

test("没选中节点时三个页签不可点，悬停看得到原因；选中节点后能点；停在其中一个时取消选中回到日志", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await openMonitor(page, clock, runId);
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");

	for (const name of ["动作", "输入输出", "产物"]) {
		await expect(tab(page, name)).toHaveAttribute("aria-disabled", "true");
		await tab(page, name).click({ force: true }); // 点不可点的页签：什么都不变
		await expect(tab(page, "日志")).toHaveAttribute("aria-selected", "true");
	}
	await page.mouse.move(10, 10); // 上面最后一下点在「产物」上，点击会收起提示：先移开再悬停
	await tab(page, "产物").hover();
	await expect(tooltip(page)).toHaveText("先在时间线上选中一个节点，再看它的产物");
	// 键盘仍能走到它们上面（一个 Tab 停靠点，← → 移动），聚焦时同样给出原因。
	await tab(page, "日志").focus();
	await page.keyboard.press("ArrowRight");
	await expect(tab(page, "动作")).toBeFocused();
	await expect(tooltip(page)).toHaveText("先在时间线上选中一个节点，再看它的动作");
	// 日志、尝试照常。
	await expect(tab(page, "日志")).not.toHaveAttribute("aria-disabled", /.+/);
	await expect(tab(page, "尝试")).not.toHaveAttribute("aria-disabled", /.+/);

	await timeline(page).locator('[data-node-row="fetch"] button').click();
	for (const name of ["动作", "输入输出", "产物"]) {
		await expect(tab(page, name)).not.toHaveAttribute("aria-disabled", /.+/);
	}
	await tab(page, "输入输出").click();
	await expect(tab(page, "输入输出")).toHaveAttribute("aria-selected", "true");

	await page.keyboard.press("Escape");
	await expect(panel(page).getByTestId("bp-scope")).toHaveText("范围：全部节点");
	await expect(tab(page, "日志")).toHaveAttribute("aria-selected", "true");
	await expect(tab(page, "输入输出")).toHaveAttribute("aria-disabled", "true");
});
