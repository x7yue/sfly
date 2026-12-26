// 运行监控页的底部面板：日志（级别筛选、时间轴标点、向上加载、下载、Agent 时间的提示行）、产物的列出与时间，以及 E 键只看 ERROR。

import type { Page } from "@playwright/test";
import { type AssignedTask, LogLevel, LogSource } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { logLine, openMonitor, runningScenario } from "./monitor-scenario";

const timeline = (page: Page) => page.getByRole("region", { name: "链路时间线" });

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });

const nodeButton = (page: Page, id: string) =>
	timeline(page).locator(`[data-node-row="${id}"] button`);

test("日志：级别筛选、点一行在时间轴上标出该时刻、实时接续、向上加载更早的日志、下载原始日志", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	const probe = tasks.probe as AssignedTask;
	// probe 先写 350 行（第一页只读最后 300 行）。
	agent.logs(
		probe,
		Array.from({ length: 350 }, (_, i) =>
			logLine(clock, i + 1, `probe line ${i + 1}`, LogLevel.INFO, -4000),
		),
	);
	await agent.sync();
	await openMonitor(page, clock, runId, "fetch");
	const logs = panel(page).getByRole("log", { name: "日志" });
	await expect(logs).toContainText("batch committed");
	await expect(logs).toContainText("load config ok");

	await panel(page).getByRole("button", { name: "WARN", exact: true }).click();
	await expect(logs).toContainText("retrying request");
	await expect(logs).not.toContainText("batch committed");
	await panel(page).getByRole("button", { name: "全部", exact: true }).click();
	await expect(logs).toContainText("batch committed");

	// 点一行：时间轴上出现标记线，该行高亮；再点一次取消。
	const line = logs.getByRole("button", { name: /retrying request/ });
	await line.click();
	await expect(line).toHaveAttribute("data-marked", "true");
	await expect(timeline(page).locator("[data-marker-line]")).toBeVisible();
	await line.click();
	await expect(timeline(page).locator("[data-marker-line]")).toHaveCount(0);

	await expect(panel(page).getByRole("link", { name: "下载原始日志" })).toHaveAttribute(
		"href",
		`/api/tasks/${tasks.fetch?.taskId}/logs/download`,
	);

	// 执行中的节点：先读最后一页，向上加载更早的，之后的输出实时接上。
	await nodeButton(page, "probe").click();
	await expect(logs).toContainText("probe line 350");
	await expect(logs).not.toContainText("probe line 50\n");
	const older = logs.getByRole("button", { name: /加载更早的日志/ });
	await expect(older).toBeVisible();
	// 不用 click()：它会先把按钮滚进视口，滚到顶部本身就会触发加载、按钮随即消失，点击落空。按钮点下去就改叫「加载中」，这一页还没读回来：等它也没了再滚到顶，否则页后到会把视口拉回底部。
	await older.dispatchEvent("click");
	await expect(older.or(logs.getByRole("button", { name: "加载中" }))).toHaveCount(0);
	await logs.evaluate((el) => {
		el.scrollTop = 0;
	});
	// 精确匹配第 1 行：toContainText("probe line 1") 会被第一页里的「probe line 100」等提前命中。
	await expect(logs.getByText("probe line 1", { exact: true })).toBeVisible();
	// 虚拟列表滚到顶、挂上新一页后内层总高还会重算：只滚一次可能停在旧的底，高度补齐后就离底部差一截、
	// 按停读处理（胶囊不消失、实时接续看不到新行）。反复滚到底，直到确实在底部并且停读胶囊消失。
	await expect(async () => {
		const rest = await logs.evaluate((el) => {
			el.scrollTop = el.scrollHeight;
			return el.scrollHeight - el.scrollTop - el.clientHeight;
		});
		expect(rest).toBeLessThan(8);
		expect(await panel(page).getByTestId("log-back-to-latest").count()).toBe(0);
	}).toPass({ timeout: 5_000 });
	agent.logs(probe, [logLine(clock, 351, "probe live line", LogLevel.ERROR)]);
	await expect(logs).toContainText("probe live line");
});

test("日志：Agent 时间跳变时 Agent 写入的提示行来源显示为 agent，与节点自己的输出区分开", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	const probe = tasks.probe as AssignedTask;
	const notice = "Agent 时间向后跳了 613 天（2026-01-01 08:00:13 → 2027-09-06 08:00:13）";
	agent.logs(probe, [
		logLine(clock, 1, "probe started"),
		{
			seq: 2n,
			timeUnixMs: BigInt(clock.now().getTime() + 613 * 24 * 3600 * 1000),
			source: LogSource.AGENT,
			level: LogLevel.WARN,
			text: notice,
		},
	]);
	await agent.sync();
	await openMonitor(page, clock, runId, "probe");
	const logs = panel(page).getByRole("log", { name: "日志" });

	const jumped = logs.getByRole("button", { name: notice });
	await expect(jumped).toHaveAttribute("data-source", "agent");
	await expect(jumped).toHaveAttribute("data-level", "warn");
	await expect(jumped.locator("[data-log-source]")).toHaveText("agent");
	const own = logs.getByRole("button", { name: /probe started/ });
	await expect(own).toHaveAttribute("data-source", "stdout");
	await expect(own.locator("[data-log-source]")).toHaveText("stdout");
	// 跳变后的时间和运行开始那天不在同一天：整列带上日期，跳变前后的行才看得出差别。
	await expect(logs.locator("[data-log-time]")).toHaveText([
		"2026-01-01 08:00:14.000",
		"2027-09-06 08:00:14.000",
	]);
	// 控制面时间都在同一天：只显示时刻。
	await panel(page).getByRole("button", { name: "控制面时间", exact: true }).click();
	await expect(logs.locator("[data-log-time]")).toHaveText(["08:00:14.000", "08:00:14.000"]);
	await panel(page).getByRole("button", { name: "Agent 时间", exact: true }).click();

	// 只看 WARN 时提示行还在；之后的输出实时接上，提示行留在原来的位置。
	await panel(page).getByRole("button", { name: "WARN", exact: true }).click();
	await expect(jumped).toBeVisible();
	await expect(own).toHaveCount(0);
	await panel(page).getByRole("button", { name: "全部", exact: true }).click();
	agent.logs(probe, [logLine(clock, 3, "probe after the jump")]);
	await expect(logs.getByRole("button")).toContainText([
		"probe started",
		notice,
		"probe after the jump",
	]);
});

test("产物：列出选中尝试的产物并可下载", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId, tasks, agent } = await runningScenario(controlPlane, connectAgent, clock);
	// 像 Agent 一样上传：带这台 Agent 的凭据（默认的个人令牌不能上传产物）。
	const res = await controlPlane.fetch(`/tasks/${tasks.probe?.taskId}/artifacts/report.html`, {
		method: "PUT",
		headers: agent.auth,
		body: "<html>report</html>",
	});
	expect(res.status).toBe(201);
	await openMonitor(page, clock, runId, "probe");
	await panel(page).getByRole("tab", { name: "产物" }).click();
	const list = panel(page).getByRole("list", { name: "产物" });
	await expect(list).toContainText("report.html");
	await expect(list).toContainText("19 B");
	await expect(list.getByRole("link", { name: "下载 report.html" })).toHaveAttribute(
		"href",
		`/api/tasks/${tasks.probe?.taskId}/artifacts/report.html`,
	);
	await nodeButton(page, "cleanup").click();
	await expect(panel(page).getByRole("tabpanel")).toContainText("cleanup 还没有开始执行。");
});

test("产物：同时显示文件在 Agent 上的修改时间和上传时间，没有修改时间的显示未记录", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, tasks, agent } = await runningScenario(controlPlane, connectAgent, clock);
	const put = (name: string, headers: Record<string, string> = {}) =>
		controlPlane.fetch(`/tasks/${tasks.probe?.taskId}/artifacts/${name}`, {
			method: "PUT",
			headers: { ...agent.auth, ...headers },
			body: "x",
		});
	// Agent 的时间被改到了 2099 年；控制面时间是 2026-01-01 08:00:14（场景跑了 14 秒，浏览器在东八区）。
	expect((await put("dump.bin", { "x-sfly-agent-modified-ms": "4070908800123" })).status).toBe(201);
	// 旧版本 Agent 不带修改时间。
	expect((await put("legacy.bin")).status).toBe(201);
	await openMonitor(page, clock, runId, "probe");
	await panel(page).getByRole("tab", { name: "产物" }).click();
	const list = panel(page).getByRole("list", { name: "产物" });
	const dump = list.getByRole("listitem").filter({ hasText: "dump.bin" });
	await expect(dump.getByTitle("文件在 Agent 上的修改时间")).toHaveText("2099-01-01 08:00:00");
	await expect(dump.getByTitle("上传到控制面的时间")).toHaveText("2026-01-01 08:00:14");
	const legacy = list.getByRole("listitem").filter({ hasText: "legacy.bin" });
	await expect(legacy.getByTitle("文件在 Agent 上的修改时间")).toHaveText("未记录");
	await expect(legacy.getByTitle("上传到控制面的时间")).toHaveText("2026-01-01 08:00:14");
});

test("E 切到日志页签并只看 ERROR，再按一次恢复原来的级别", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	const probe = tasks.probe as AssignedTask;
	agent.logs(probe, [
		logLine(clock, 1, "probe info line", LogLevel.INFO),
		logLine(clock, 2, "probe warn line", LogLevel.WARN),
		logLine(clock, 3, "probe error line", LogLevel.ERROR),
	]);
	await agent.sync();
	await openMonitor(page, clock, runId, "probe");
	const logs = panel(page).getByRole("log", { name: "日志" });
	const level = (name: string) => panel(page).getByRole("button", { name, exact: true });
	await expect(logs).toContainText("probe info line");

	await page.keyboard.press("e");
	await expect(level("ERROR")).toHaveAttribute("aria-pressed", "true");
	await expect(logs).toContainText("probe error line");
	await expect(logs).not.toContainText("probe warn line");
	await page.keyboard.press("e");
	await expect(level("全部")).toHaveAttribute("aria-pressed", "true");
	await expect(logs).toContainText("probe info line");

	await level("WARN").click();
	await expect(logs).not.toContainText("probe info line");
	await panel(page).getByRole("tab", { name: "尝试" }).click();
	await page.keyboard.press("e");
	await expect(panel(page).getByRole("tab", { name: "日志" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(level("ERROR")).toHaveAttribute("aria-pressed", "true");
	await expect(logs).not.toContainText("probe warn line");
	await page.keyboard.press("e");
	await expect(level("WARN")).toHaveAttribute("aria-pressed", "true");
	await expect(logs).toContainText("probe warn line");
	await expect(logs).not.toContainText("probe info line");
});
