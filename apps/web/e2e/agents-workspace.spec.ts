// 04-E Agent 管理：KPI 4 卡、槽位表（含空机位行）、接入面板（3 步 + 可复制的命令）和「接入 Agent」弹窗。

import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { box } from "./support";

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
	await expect(page.locator('[data-kpi="latency"]')).toContainText("尚未采集延迟数据");
	await expect(page.locator('[data-kpi="latency"]')).not.toContainText("口径待定");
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

	// 有 Agent 时页内不再常驻接入面板：接入入口只有页头的「接入 Agent」弹窗
	await expect(page.locator('[data-slot="connect-panel"]')).toHaveCount(0);
	await expect(page.getByRole("region", { name: "接入一个新的 Agent" })).toHaveCount(0);

	// 下方仍保留每台 Agent 的机架面板（凭据 / 停用 / 注销 / 立即更新入口）
	await expect(page.getByRole("region", { name: "agent-a", exact: true })).toBeVisible();
});

test("接入弹窗的命令可复制；空机位行的「接入」和页头「接入 Agent」打开同一个弹窗", async ({
	page,
	context,
	connectAgent,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await connectAgent({ name: "agent-a", agentVersion: "1.2.3" });
	await page.goto("/agents");

	// 有 Agent 时接入入口只有页头的「接入 Agent」弹窗；弹窗里的命令可复制
	await page.getByRole("button", { name: "接入 Agent" }).click();
	const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
	await expect(dialog.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);
	await dialog.getByRole("button", { name: "复制" }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
	await expect(dialog.getByRole("button", { name: "为新 Agent 签发凭据" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();

	// 空机位行的「接入」打开同一个弹窗
	await page
		.locator('[data-slot="empty-bay-row"]')
		.getByRole("button", { name: "接入", exact: true })
		.click();
	await expect(dialog.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
});

test("1920 宽：Agent 详情卡是两列网格；管理操作有主次层级（凭据描边、停用 ghost、注销 danger）", async ({
	page,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a", agentVersion: "1.2.3" });
	await connectAgent({ name: "agent-b", agentVersion: "1.2.3" });
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/agents");
	const a = page.getByRole("region", { name: "agent-a", exact: true });
	const b = page.getByRole("region", { name: "agent-b", exact: true });
	await expect(a).toBeVisible();
	await expect(b).toBeVisible();
	const boxA = await box(a);
	const boxB = await box(b);
	// 两张卡并排：顶边对齐、右边一张在左边一张的右边，宽度相同。
	expect(Math.round(boxB.y)).toBe(Math.round(boxA.y));
	expect(boxB.x).toBeGreaterThan(boxA.x + boxA.width);
	expect(Math.round(boxB.width)).toBe(Math.round(boxA.width));

	const header = a.locator("header");
	const credentials = header.getByRole("button", { name: "agent-a 的凭据" });
	const disable = header.getByRole("button", { name: "停用 agent-a" });
	const deregister = header.getByRole("button", { name: "注销 agent-a" });
	await expect(credentials).toHaveAttribute("data-variant", "default");
	await expect(disable).toHaveAttribute("data-variant", "ghost");
	await expect(deregister).toHaveAttribute("data-variant", "danger");

	// 回到窄屏（默认 1440）时单列排。
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect
		.poll(async () => {
			const [one, two] = [await box(a), await box(b)];
			return two.y > one.y + one.height;
		})
		.toBe(true);
});

test("没有 Agent 时：空态卡内联三步接入说明 + 页头「接入 Agent」打开弹窗", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto("/agents");
	const empty = page.getByRole("region", { name: "还没有 Agent 连接" });
	await expect(empty).toBeVisible();
	await expect(empty).toContainText("点页头的「接入 Agent」");
	await expect(page.locator('[data-slot="kpi-card"]')).toHaveCount(0);
	// 空态整页只有一份注册命令（在下方内联的接入说明第 1 步里）。
	await expect(page.locator('[data-slot="code-block"]')).toHaveCount(1);

	// 0-Agent 空态里直接内联三步接入说明，命令可复制
	const panel = page.getByRole("region", { name: "接入一个新的 Agent" });
	await expect(panel).toBeVisible();
	await expect(panel.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(panel.locator('[data-slot="code-block"]')).toHaveText(command);
	await panel.getByRole("button", { name: "复制" }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);

	await page.getByRole("button", { name: "接入 Agent" }).click();
	const dialog = page.getByRole("dialog", { name: "接入一个新的 Agent" });
	await expect(dialog.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(dialog.locator('[data-slot="code-block"]')).toHaveText(command);
});
