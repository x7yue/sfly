// 运行监控页的失败运行与运行切换，以及尝试页签里显示的 Agent 时间。

import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import { type AssignedTask, agentClock, ErrorKind } from "../../server/test/support/fake-agent.js";
import { type E2eFixtures, expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";

const timeline = (page: Page) => page.getByRole("region", { name: "链路时间线" });

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });

const nodeButton = (page: Page, id: string) =>
	timeline(page).locator(`[data-node-row="${id}"] button`);

test("失败的运行：默认选中失败的节点，页内横幅写失败摘要（可收起，收起后回到顶栏）；再次运行沿用上次的参数（secret 参数除外）进入新运行；运行切换列出同场景的运行", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	await agent.succeed(tasks.probe as AssignedTask);
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 仍然漏拦", ErrorKind.NODE_ERROR);
	const cleanup = await agent.nextAssign();
	clock.advance(1000);
	await agent.succeed(cleanup);
	await openMonitor(page, clock, runId);

	const header = page.getByRole("banner");
	await expect(header.getByTestId("run-status")).toHaveText("失败");
	await expect(header.getByTestId("run-elapsed")).toHaveText("耗时 15.0s");
	await expect(nodeButton(page, "verify")).toHaveAttribute("aria-pressed", "true");
	await expect(timeline(page).getByText("实时跟随")).toHaveCount(0);
	await expect(page).toHaveTitle("✕ 失败 · 日终数据处理 · sfly");

	const banner = page.getByRole("region", { name: "运行失败" });
	await expect(banner.getByTestId("run-failure")).toHaveText(
		"失败于 verify（第 2 次尝试）· AssertionError: 仍然漏拦",
	);
	await expect(header.getByTestId("run-failure")).toHaveCount(0);
	await banner.getByRole("button", { name: "查看失败节点" }).click();
	await expect(panel(page).getByRole("tab", { name: "尝试" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(panel(page).getByRole("article", { name: "verify 第 2 次尝试" })).toContainText(
		"仍然漏拦",
	);
	await banner.getByRole("button", { name: "收起" }).click();
	await expect(banner).toHaveCount(0);
	const failure = header.getByTestId("run-failure");
	await expect(failure).toHaveText("失败于 verify（第 2 次尝试）· AssertionError: 仍然漏拦");
	await panel(page).getByRole("tab", { name: "日志" }).click();
	await failure.click();
	await expect(panel(page).getByRole("tab", { name: "尝试" })).toHaveAttribute(
		"aria-selected",
		"true",
	);

	await header.getByRole("button", { name: "再次运行" }).click();
	const rerun = page.getByRole("dialog", { name: "再次运行 · 日终数据处理" });
	await expect(rerun.getByRole("textbox", { name: /^region/ })).toHaveValue("cn-east");
	// secret 参数不沿用上次的值；它的默认值引用项目密钥，表单里留空，留空由控制面取密钥当时的值。
	await expect(rerun.getByRole("textbox", { name: /^token/ })).toHaveValue("");
	await rerun.getByRole("button", { name: "触发运行" }).click();
	await expect(page).not.toHaveURL(new RegExp(runId));
	await expect(rerun).toHaveCount(0);
	await expect(header.getByRole("button", { name: "取消运行" })).toBeVisible();

	await header.getByRole("button", { name: /切换运行/ }).click();
	const menu = page.getByRole("menu");
	await expect(menu.getByRole("menuitem")).toHaveCount(2);
	await menu.getByRole("menuitem", { name: new RegExp(runId.slice(0, 8)) }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}`));
	await expect(header.getByTestId("run-status")).toHaveText("失败");
});

test("运行切换菜单里，已请求取消、还在等待清理的运行显示「取消中」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	const res = await controlPlane.fetch(`/runs/${runId}/cancel`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: "{}",
	});
	expect(res.ok).toBe(true);
	await openMonitor(page, clock, runId);

	const header = page.getByRole("banner");
	await expect(header.getByTestId("run-status")).toHaveText("取消中");
	await header.getByRole("button", { name: /切换运行/ }).click();
	const item = page
		.getByRole("menu")
		.getByRole("menuitem", { name: new RegExp(runId.slice(0, 8)) });
	await expect(item).toContainText("取消中");
	await expect(item).not.toContainText("运行中");
});

// 节点详情里任务开始和结束时的时钟偏差（#175，ADR 0018）。
test.describe("尝试页签的 Agent 时间", () => {
	const DAY = 86_400_000;

	/** agent-a 的时间比控制面快 offsetMs：ping 节点执行 10 秒后成功，打开监控页的「尝试」页签。 */
	async function finishedPing(
		{
			page,
			controlPlane,
			connectAgent,
			clock,
		}: Pick<E2eFixtures, "controlPlane" | "connectAgent" | "clock"> & { page: Page },
		offsetMs: number,
	) {
		const start = clock.now().getTime();
		// 单调时钟读数 5000 对应控制面时间 start。
		const reading = () => {
			const now = clock.now().getTime();
			return agentClock(now + offsetMs, 5_000 + now - start);
		};
		const agent = await connectAgent({
			name: "agent-a",
			installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
			...reading(),
		});
		await publishPackage(controlPlane);
		const runId = await triggerRun(
			controlPlane,
			await createScenario(controlPlane, "改时间测试", scenarioUsing("agent-a")),
		);
		const task = await agent.nextAssign({ clock: reading() });
		clock.advance(10_000);
		await agent.succeed(task, {}, reading());

		await openMonitor(page, clock, runId, "ping");
		await panel(page).getByRole("tab", { name: "尝试" }).click();
		return panel(page).getByRole("article", { name: "ping 第 1 次尝试" });
	}

	test("偏差 613 天：开始和结束同时显示控制面时间和 Agent 时间，并提示不一致", async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const attempt = await finishedPing({ page, controlPlane, connectAgent, clock }, 613 * DAY);

		await expect(attempt.getByRole("definition")).toHaveText([
			"08:00:00",
			"08:00:00（Agent 时间 2027-09-06 08:00:00）",
			"08:00:10（Agent 时间 2027-09-06 08:00:10）",
		]);
		const notice = attempt.getByText("这个任务执行期间 Agent 时间与控制面不一致");
		await expect(notice).toHaveText(
			"这个任务执行期间 Agent 时间与控制面不一致：开始时比控制面快 613 天，结束时快 613 天",
		);
		// 提示换行时不留孤字（「天」单独掉到下一行），窄窗口里也一样；两行的 Agent 时间左边对齐。
		for (const size of [
			{ width: 1440, height: 900 },
			{ width: 1024, height: 768 },
		]) {
			await page.setViewportSize(size);
			const lines = await notice.evaluate((el) => {
				const range = document.createRange();
				const counts = new Map<number, number>();
				const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					for (let i = 0; i < (node.textContent ?? "").length; i++) {
						range.setStart(node, i);
						range.setEnd(node, i + 1);
						const top = Math.round(range.getBoundingClientRect().top);
						counts.set(top, (counts.get(top) ?? 0) + 1);
					}
				}
				return [...counts.values()];
			});
			expect(Math.min(...lines), `${size.width} 宽时每行的字数 ${lines}`).toBeGreaterThan(4);
			const agentTimes = attempt.locator("[data-agent-time]");
			await expect(agentTimes).toHaveCount(2);
			const [start, end] = await Promise.all([
				agentTimes.nth(0).boundingBox(),
				agentTimes.nth(1).boundingBox(),
			]);
			expect(start?.x).toBe(end?.x);
			expect(start?.height).toBe(end?.height);
		}
	});

	test("偏差 1 秒：只显示一个时间，没有不一致的提示", async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const attempt = await finishedPing({ page, controlPlane, connectAgent, clock }, 1_000);

		await expect(attempt.getByRole("definition")).toHaveText(["08:00:00", "08:00:00", "08:00:10"]);
		await expect(attempt).not.toContainText("Agent 时间");
	});
});
