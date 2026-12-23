// 运行监控页（#1403 切片 1）：画布壳层 + 顶栏三态（02-A 运行中 / 02-B 失败定位 / 02-C 等待 Agent 槽位）+ 只读画布。

import { type AssignedTask, ErrorKind } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { queuedOffline } from "./monitor-queue-scenario";
import { runningScenario } from "./monitor-scenario";

test("02-A 运行中：画布壳层顶栏（面包屑、运行号、耗时、运行中、只读快照、复制运行号 + 打开场景）与只读画布", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await runningScenario(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/runs/${runId}`);

	const header = page.getByRole("banner");
	await expect(header.getByRole("link", { name: "返回运行记录" })).toBeVisible();
	await expect(header.getByRole("navigation", { name: "面包屑" })).toContainText("运行监控");
	await expect(header.getByTestId("run-status")).toContainText("运行中");
	await expect(header.getByText("只读快照")).toBeVisible();
	await expect(header.getByTestId("run-elapsed")).toHaveText(/\d+ (秒|分)/);
	await expect(header.getByRole("button", { name: "复制运行号" })).toBeVisible();
	await expect(header.getByRole("link", { name: "打开场景" })).toHaveAttribute(
		"href",
		/orchestrations\/.*\?run=/,
	);
	await expect(header.getByRole("button", { name: "重新运行" })).toHaveCount(0);
	await expect(header.getByRole("button", { name: "取消排队" })).toHaveCount(0);

	await expect(page.getByRole("region", { name: /运行监控画布/ })).toBeVisible();
	await expect(page.getByRole("complementary", { name: "检查器" })).toBeVisible();
	await expect(page.getByRole("region", { name: "运行日志" })).toBeVisible();
});

test("02-B 失败定位：顶栏复制运行号 + 重新运行，失败节点自动选中并显示错误摘要与重试", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	const { agent, tasks, runId } = running;
	await agent.fail(tasks.probe as AssignedTask, "TimeoutError: probe 超时", ErrorKind.NODE_ERROR);
	await agent.fail(tasks.verify as AssignedTask, "AssertionError: 仍然漏拦", ErrorKind.NODE_ERROR);
	const cleanup = await agent.nextAssign();
	clock.advance(1000);
	await agent.succeed(cleanup);
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/runs/${runId}`);

	const header = page.getByRole("banner");
	await expect(header.getByTestId("run-status")).toContainText("失败");
	await expect(header.getByRole("button", { name: "复制运行号" })).toBeVisible();
	await expect(header.getByRole("button", { name: "重新运行" })).toBeVisible();
	await expect(header.getByRole("link", { name: "打开场景" })).toHaveCount(0);

	const inspector = page.getByRole("complementary", { name: "检查器" });
	await expect(inspector.getByTestId("failure-area")).toContainText("AssertionError");
	await expect(inspector.getByRole("link", { name: "重试此节点" })).toBeVisible();
});

test("02-C 等待 Agent 槽位：顶栏取消排队 + 打开场景，耗时为已等待", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId } = await queuedOffline(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/runs/${runId}`);

	const header = page.getByRole("banner");
	await expect(header.getByTestId("run-status")).toContainText("排队中");
	await expect(header.getByTestId("run-elapsed")).toHaveText(/已等待/);
	await expect(header.getByRole("button", { name: "取消排队" })).toBeVisible();
	await expect(header.getByRole("link", { name: "打开场景" })).toBeVisible();
	await expect(header.getByRole("button", { name: "复制运行号" })).toHaveCount(0);
	await expect(page.getByRole("region", { name: "运行日志" })).toContainText("尚无新日志");
});
