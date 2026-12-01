import type { Page } from "@playwright/test";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { decide, setupPendingOperations as setup, submitSave } from "./pending-operations-support";

// 会话页以外看得到哪个会话有待批准的操作（#1085）：助手页的会话列表在状态下面写「N 条待批准」，侧边栏「助手」带当前用户能处理的条数。
// 都是真的控制面：会话令牌对没勾选的场景保存版本，得到 202、存成待批准的操作。

const row = (page: Page, session: string) => page.locator(`[data-session="${session}"]`);
const navCount = (page: Page) => page.getByTestId("nav-count-助手");

test("会话列表写出有待批准的操作的会话，侧边栏「助手」带条数；处理之后都消失", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto("/sessions");
	await expect(row(page, session).getByTestId("list-status")).toHaveText("空闲");
	await expect(row(page, session).getByTestId("list-pending")).toHaveText("1 条待批准");
	await expect(navCount(page)).toHaveText("11 条待批准");
	await expect(page.getByRole("link", { name: /^助手/ })).toHaveAccessibleName("助手 1 条待批准");

	// 别的页面上侧边栏照样有数。
	await page.goto("/orchestrations");
	await expect(navCount(page)).toContainText("1 条待批准");

	await decide(controlPlane, session, operation.id, "approve");
	await page.goto("/sessions");
	await expect(row(page, session).getByTestId("list-status")).toHaveText("空闲");
	await expect(row(page, session).getByTestId("list-pending")).toHaveCount(0);
	await expect(navCount(page)).toHaveCount(0);
});

test("只读成员：列表照样写「1 条待批准」，侧边栏不带数（他处理不了）", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	await submitSave(controlPlane, token, scenario);
	await page.context().clearCookies();
	await signInAs(page.context(), controlPlane, { login: "ops_reader", role: "read_only" });
	await page.goto("/sessions");
	await expect(row(page, session).getByTestId("list-pending")).toHaveText("1 条待批准");
	await expect(navCount(page)).toHaveCount(0);
});
