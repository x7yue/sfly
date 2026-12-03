import {
	installSessionStream,
	sessionView,
	stubSessionDetail,
	userMessage,
} from "./assistant-support";
import { expect, test } from "./fixtures";

// 助手是项目首页（#553）：原来的 /p/<项目>/sessions 跳到首页；会话页（在 /sessions/ 下）里侧边栏的「助手」仍是当前项。

test("原来的 /p/<项目>/sessions 跳到项目首页；会话页里导航的「助手」仍是当前项", async ({
	page,
}) => {
	await page.goto("/p/default/sessions");
	await expect(page).toHaveURL(/\/p\/default$/);
	await expect(page.getByRole("heading", { level: 1, name: "助手" })).toBeVisible();

	const view = sessionView({ status: "idle" });
	await installSessionStream(page);
	await stubSessionDetail(page, view, [userMessage(1)]);
	await page.goto(`/sessions/${view.id}`);
	await expect(page.getByTestId("session-status")).toBeVisible();
	const nav = page.getByRole("navigation", { name: "主导航" });
	await expect(nav.getByRole("link", { name: "助手" })).toHaveAttribute("aria-current", "page");
	await expect(nav.getByRole("link", { name: "控制台" })).not.toHaveAttribute("aria-current");
});
