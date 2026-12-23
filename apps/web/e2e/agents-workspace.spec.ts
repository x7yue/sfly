// 04-E Agent 管理：KPI 4 卡、槽位表（含空机位行）、接入面板（3 步 + 可复制的命令）和「接入 Agent」弹窗。

import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.use({ controlPlaneOptions: { version: "1.2.3", publicHttpUrl: "http://sfly.internal:8080" } });

const command =
	"(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL http://sfly.internal:8080/install.sh | sh -s -- --name <名称>)";

const slotRow = (page: Page, name: string) =>
	page.locator(`[data-slot="agent-slot-row"][data-agent="${name}"]`);

test("有 Agent 时：KPI 4 卡、槽位表一行、空机位行和接入面板", async ({ page, connectAgent }) => {
	await connectAgent({ name: "agent-a", agentVersion: "1.2.3", slots: 4 });
	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理", level: 1 })).toBeVisible();

	// KPI 4 卡
	await expect(page.locator('[data-slot="kpi-card"]')).toHaveCount(4);
	await expect(page.locator('[data-kpi="online"]')).toContainText("在线 Agent");
	await expect(page.locator('[data-kpi="online"]')).toContainText("1 / 1 台");
	await expect(page.locator('[data-kpi="slots"]')).toContainText("槽位占用");
	await expect(page.locator('[data-kpi="slots"]')).toContainText("0 / 4");
	await expect(page.locator('[data-kpi="latency"]')).toContainText("平均延迟");
	await expect(page.locator('[data-kpi="latency"]')).toContainText("口径待定");
	await expect(page.locator('[data-kpi="heartbeat"]')).toContainText("最近心跳");
	await expect(page.locator('[data-kpi="heartbeat"]')).toContainText("agent-a");

	// 槽位表：7 列，每台 Agent 一行
	const table = page.getByRole("table", { name: "Agent 槽位表" });
	for (const head of ["Agent", "状态", "心跳", "槽位", "延迟", "版本", "操作"]) {
		await expect(table.getByRole("columnheader", { name: head, exact: true })).toBeVisible();
	}
	const row = slotRow(page, "agent-a");
	await expect(row).toBeVisible();
	await expect(row.locator('[data-slot="status-capsule"]')).toContainText("在线");
	await expect(row).toContainText("127.0.0.1");
	await expect(row).toContainText("0/4");
	await expect(row).toContainText("—");
	await expect(row).toContainText("agent v1.2.3");
	await expect(row.getByRole("link", { name: "详情" })).toHaveAttribute("href", "#agent-agent-a");

	// 空机位行：编号接着 Agent 数量，管理员有「接入」按钮
	const bay = page.locator('[data-slot="empty-bay-row"]');
	await expect(bay).toHaveCount(1);
	await expect(bay).toContainText("空机位 02");
	await expect(bay).toContainText("接入后自动出现在这里");
	await expect(bay.getByRole("button", { name: "接入", exact: true })).toBeVisible();

	// 接入面板：3 步 + 命令
	const panel = page.getByRole("region", { name: "接入一个新的 Agent" });
	await expect(panel).toBeVisible();
	await expect(panel.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(panel.locator('[data-slot="code-block"]')).toHaveText(command);

	// 下方仍保留每台 Agent 的机架面板（凭据 / 停用 / 注销 / 立即更新入口）
	await expect(page.getByRole("region", { name: "agent-a", exact: true })).toBeVisible();
});

test("接入面板的命令可复制；空机位行的「接入」和页头「接入 Agent」打开同一个弹窗", async ({
	page,
	context,
	connectAgent,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await connectAgent({ name: "agent-a", agentVersion: "1.2.3" });
	await page.goto("/agents");

	const panel = page.getByRole("region", { name: "接入一个新的 Agent" });
	await panel.getByRole("button", { name: "复制" }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);

	// 空机位行的「接入」打开接入弹窗
	await page
		.locator('[data-slot="empty-bay-row"]')
		.getByRole("button", { name: "接入", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
	await expect(dialog.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();

	// 页头的「接入 Agent」打开同一个弹窗，里面有「为新 Agent 签发凭据」
	await page.getByRole("button", { name: "接入 Agent" }).click();
	await expect(dialog.getByRole("button", { name: "为新 Agent 签发凭据" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("没有 Agent 时：空态卡 + 页头「接入 Agent」打开弹窗", async ({ page }) => {
	await page.goto("/agents");
	const empty = page.getByRole("region", { name: "还没有 Agent 连接" });
	await expect(empty).toBeVisible();
	await expect(empty).toContainText("点页头的「接入 Agent」");
	await expect(empty.locator('[data-slot="code-block"]')).toHaveText(command);
	await expect(page.locator('[data-slot="kpi-card"]')).toHaveCount(0);

	await page.getByRole("button", { name: "接入 Agent" }).click();
	const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
	await expect(dialog.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);
});
