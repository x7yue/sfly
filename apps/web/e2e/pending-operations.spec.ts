import type { Page } from "@playwright/test";
import { TestAccounts } from "../../server/test/support/credentials.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { decide, setupPendingOperations as setup, submitSave } from "./pending-operations-support";

// 会话页的待批准的操作（#496）：会话令牌对没勾选的场景保存版本，控制面不执行、存成待批准的操作（202）。会话页右栏最上面的卡片写出
// 种类、原请求、越权的原因、谁发起；有权限的人点「批准」，控制面以他的身份执行，卡片变成执行成功；点「拒绝」变成已拒绝；没有范围的人
// 按钮不可用、写明缺什么；发起人已经没有权限时批准被拒（409），卡片写出控制面的说明。都是真的控制面，事件流推来的 `operation` 事件刷新卡片。

/** 场景此刻的最新版本号。 */
async function headVersion(controlPlane: TestControlPlane, scenario: string): Promise<number> {
	const res = await controlPlane.fetch(`/orchestrations/${scenario}`);
	return ((await res.json()) as { head_version: number }).head_version;
}

const panel = (page: Page) => page.getByTestId("pending-operations");
const card = (page: Page, id: string) => page.locator(`[data-operation-card="${id}"]`);
const records = (page: Page) =>
	page.getByRole("list", { name: "会话的时间线" }).getByTestId("record-operation");

test("看到待批准的操作：种类、原请求（场景 ID 链到场景页）、原因、谁发起；批准之后执行成功，时间线上有两行记录", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
	await expect(one.getByTestId("pending-operation-kind")).toHaveText("改动勾选范围以外的场景");
	// 路径里的场景 ID 写前 8 位、链到场景页；完整的路径在悬停提示里。
	const request = one.getByTestId("pending-operation-request");
	await expect(request).toContainText(`POST /orchestrations/${scenario.slice(0, 8)}…/versions`);
	await expect(request).toHaveAttribute("title", `POST /orchestrations/${scenario}/versions`);
	await expect(request.getByRole("link")).toHaveAttribute("href", `/orchestrations/${scenario}`);
	await expect(one.getByTestId("pending-operation-reason")).toContainText("越权的原因：");
	await expect(one.getByTestId("pending-operation-requested")).toHaveText("小编 发起");
	await expect(page.getByTestId("pending-operations-count")).toContainText("1 条待批准");
	await expect(records(page)).toHaveCount(1);
	await expect(records(page).first()).toContainText("待批准的操作：改动勾选范围以外的场景");

	await one.getByTestId("pending-operation-approve").click();
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已批准，执行成功");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("tester 批准");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("HTTP 201");
	await expect(one.getByTestId("pending-operation-approve")).toHaveCount(0);
	await expect(page.getByTestId("pending-operations-count")).toHaveCount(0);
	// 按钮随处理消失，焦点交给这张卡片，不落在 body 上。
	await expect(one).toBeFocused();
	// 时间线上：新建一行、执行成功一行（「正在执行」不单独一行）。
	await expect(records(page)).toHaveCount(2);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "succeeded");
	// 控制面以批准人的身份保存了第 2 版。
	expect(await headVersion(controlPlane, scenario)).toBe(2);
});

test("拒绝：不执行，卡片变成已拒绝，写谁拒绝的", async ({ page, controlPlane }) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await one.getByTestId("pending-operation-reject").click();
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已拒绝");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("tester 拒绝");
	await expect(one.getByTestId("pending-operation-reject")).toHaveCount(0);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "rejected");
	expect(await headVersion(controlPlane, scenario)).toBe(1);
});

test("页面开着时助手又越权一次、别人在别处批准：卡片由事件流推来，不用刷新；待批准的排在前面", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const first = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	await card(page, first.id).getByTestId("pending-operation-reject").click();
	await expect(card(page, first.id)).toHaveAttribute("data-status", "rejected");

	const second = await submitSave(controlPlane, token, scenario);
	await expect(card(page, second.id)).toHaveAttribute("data-status", "pending");
	const order = await panel(page)
		.getByTestId("pending-operation")
		.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-operation-card")));
	expect(order).toEqual([second.id, first.id]);

	// 别人在别处批准了它：卡片跟着变，按钮消失。
	await decide(controlPlane, session, second.id, "approve");
	await expect(card(page, second.id)).toHaveAttribute("data-status", "succeeded");
	await expect(card(page, second.id).getByTestId("pending-operation-approve")).toHaveCount(0);
});

test("没有「编辑」范围的人：卡片照样看得到，按钮不可用并写明缺什么", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.context().clearCookies();
	await signInAs(page.context(), controlPlane, { login: "ops_reader", role: "read_only" });
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
	for (const verb of ["approve", "reject"]) {
		const button = one.getByTestId(`pending-operation-${verb}`);
		await expect(button).toHaveAttribute("aria-disabled", "true");
		await expect(button).toHaveAccessibleDescription("你没有「编辑」范围，不能批准或拒绝这一条");
	}
	await expect(one.getByTestId("pending-operation-no-scope")).toBeVisible();
	// 点了也不发请求。
	await one.getByTestId("pending-operation-approve").click({ force: true });
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
});

test("发起人已经没有权限：批准被拒（409），卡片写出控制面的说明，变成已作废", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token, editor } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.member("default", editor, "read_only");
	} finally {
		await accounts.close();
	}
	await one.getByTestId("pending-operation-approve").click();
	await expect(one.getByRole("alert")).toContainText("没有批准成：发起人此刻已经没有「编辑」范围");
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已作废");
	await expect(one.getByTestId("pending-operation-outcome")).toContainText(
		"发起人此刻已经没有「编辑」范围",
	);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "void");
	await expect(page.getByTestId("record-operation-outcome")).toContainText("操作作废");
});
