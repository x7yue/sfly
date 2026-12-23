// 运行监控页（#1403 切片 1）：画布壳层 + 顶栏三态（02-A 运行中 / 02-B 失败定位 / 02-C 等待 Agent 槽位）+ 只读画布。

import { type AssignedTask, ErrorKind, LogLevel } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { queuedOffline } from "./monitor-queue-scenario";
import { logLine, runningScenario } from "./monitor-scenario";

test("02-A 运行中：画布壳层顶栏（面包屑、运行号、耗时、运行中、只读快照、复制运行号 + 打开场景）与只读画布", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const running = await runningScenario(controlPlane, connectAgent, clock);
	const { runId, agent, tasks } = running;
	// 再补 30 行日志，让抽屉里的日志超出一屏，才能上滚停读。
	const verify = tasks.verify as AssignedTask;
	agent.logs(
		verify,
		Array.from({ length: 30 }, (_, i) => logLine(clock, i + 1, `校验日志 ${i + 1}`)),
	);
	await agent.sync();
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
	const inspector = page.getByRole("complementary", { name: "检查器" });
	await expect(inspector).toBeVisible();
	// 检查器内两个页签：运行 / 输入输出（旧的五个页签收进抽屉与这两个页签）。
	await expect(inspector.getByRole("tab")).toHaveCount(2);
	await expect(inspector.getByRole("tab", { name: "运行" })).toBeVisible();
	await expect(inspector.getByRole("tab", { name: "输入输出" })).toBeVisible();
	await expect(inspector).toContainText("运行 #");

	// 日志抽屉：真实日志流（fetch 的 4 行 + verify 的 30 行），默认跟随末尾。
	const drawer = page.getByRole("region", { name: "运行日志" });
	await expect(drawer).toBeVisible();
	await expect(drawer.getByTestId("log-drawer-status")).toHaveText("跟随末尾");
	const log = drawer.getByRole("log", { name: "日志" });
	await expect(log).toContainText("batch committed");
	await expect(log).toContainText("校验日志 30");
	await expect(drawer.getByTestId("log-back-to-latest")).toHaveCount(0);

	// 停读：上滚离开末尾，抽屉头写「已停读」，胶囊浮出。
	await log.evaluate((el) => {
		el.scrollTop = 0;
		el.dispatchEvent(new Event("scroll"));
	});
	await expect(drawer.getByTestId("log-drawer-status")).toHaveText("已停读");
	await expect(drawer.getByTestId("log-back-to-latest")).toHaveText("↓ 回到最新");

	// 停读期间来了新行：计数写进抽屉头和胶囊。
	agent.logs(verify, [logLine(clock, 31, "停读期间的新行", LogLevel.WARN)]);
	await agent.sync();
	await expect(drawer.getByTestId("log-drawer-status")).toHaveText("已停读 · 新增 1 行");
	await expect(drawer.getByTestId("log-back-to-latest")).toHaveText("↑ 新增 1 行 · 回到最新");

	// 回到最新：恢复跟随，胶囊消失，新行可见。
	await drawer.getByTestId("log-back-to-latest").click();
	await expect(drawer.getByTestId("log-drawer-status")).toHaveText("跟随末尾");
	await expect(drawer.getByTestId("log-back-to-latest")).toHaveCount(0);
	await expect(log).toContainText("停读期间的新行");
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
	// 「运行」页签列出各次尝试；「输入输出」页签显示已解析的输入输出与产物。
	await expect(inspector.getByTestId("inspector-attempts")).toContainText("第 1 次尝试");
	await inspector.getByRole("tab", { name: "输入输出" }).click();
	await expect(inspector).toContainText("输入（已解析，secret 值已打码）");
	await expect(inspector.getByTestId("inspector-artifacts")).toContainText("产物");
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

	// 「取消排队」先弹确认件：焦点在安全的「继续排队」上，取消后回到运行记录。
	await header.getByRole("button", { name: "取消排队" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("取消排队");
	await expect(dialog).toContainText("等待 Agent 槽位");
	await expect(dialog.getByRole("button", { name: "继续排队" })).toBeFocused();
	await dialog.getByRole("button", { name: "继续排队" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(header.getByTestId("run-status")).toContainText("排队中");

	await header.getByRole("button", { name: "取消排队" }).click();
	const confirm = page.getByRole("dialog");
	await expect(confirm.getByRole("button", { name: "取消排队" })).toBeVisible();
	await confirm.getByRole("button", { name: "取消排队" }).click();
	await expect(page).toHaveURL(/\/p\/[^/]+\/runs$/);
});
