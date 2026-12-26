// Agent 管理页的版本：低于最低支持版本的拒绝连接，与控制面版本不一致时的更新流程，以及立即更新失败。

// 控制面版本固定为 1.2.3：与它一致的 Agent 才会被派任务（ADR 0014）。

import type { Page } from "@playwright/test";
import { MIN_AGENT_VERSION } from "../../server/src/agents/min-agent-version.js";
import { AgentUpdateState } from "../../server/test/support/fake-agent.js";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage, scenarioUsing, triggerRun } from "./support";

test.use({ controlPlaneOptions: { version: "1.2.3" } });

/** 一台 Agent 的机架（面板的名称是 Agent 名称）。 */
const rack = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 机架头部：状态、告警、名称、版本、系统、对外地址、最后在线。 */
const header = (page: Page, name: string) => rack(page, name).locator("header");

/** 机架里的槽位格：占用的格子和合并的空闲条。 */
const slotCells = (page: Page, name: string) =>
	rack(page, name).getByRole("list", { name: "槽位" }).locator(":scope > li");

test("版本低于最低支持版本的 Agent 连接被拒绝：页顶列出它的名字、版本和手动升级的下一步，升级之后不再列出", async ({
	page,
	connectAgent,
}) => {
	await connectAgent({ name: "agent-a" });
	await expect(connectAgent({ name: "old-box", agentVersion: "0.3.9" })).rejects.toThrow(
		/低于控制面支持的最低版本/,
	);
	await page.goto("/agents");
	const banner = page.getByRole("region", { name: "1 台 Agent 版本太旧，连接被拒绝" });
	await expect(banner).toContainText(`old-box：版本 0.3.9 低于最低支持的 ${MIN_AGENT_VERSION}`);
	await expect(banner).toContainText("手动升级：重新运行安装命令，名称和凭据不变");
	await expect(banner.getByRole("link", { name: "安装 Agent" })).toBeVisible();
	// 被拒的那台没有登记，不在下面的机架里。
	await expect(rack(page, "old-box")).toHaveCount(0);
	await expect(rack(page, "agent-a")).toBeVisible();

	// 升级之后连上：重新打开页面，确定地读一次列表（不等轮询）。
	await connectAgent({ name: "old-box", agentVersion: "1.2.3" });
	await page.reload();
	await expect(rack(page, "agent-a")).toBeVisible();
	await expect(banner).toHaveCount(0);
	await expect(rack(page, "old-box")).toBeVisible();
});

test.describe("版本不一致", () => {
	test.use({ controlPlaneOptions: { version: "2.0.0" } });

	test("显示更新状态和 Agent、控制面各自的版本号；版本一致的 Agent 照常显示在线", async ({
		page,
		connectAgent,
	}) => {
		const report = async (
			name: string,
			update: { state: AgentUpdateState; remainingTasks?: number; reason?: string },
		) => {
			const agent = await connectAgent({ name, agentVersion: "1.0.0" });
			agent.send({ case: "heartbeat", value: { runningTasks: [], update } });
			await agent.sync();
		};
		await connectAgent({ name: "agent-current" });
		await connectAgent({ name: "agent-old", agentVersion: "1.0.0" });
		await report("agent-waiting", { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 2 });
		await report("agent-manual", {
			state: AgentUpdateState.MANUAL_UPGRADE_REQUIRED,
			reason: "已指定 --no-auto-update，不自动更新",
		});
		await report("agent-failed", { state: AgentUpdateState.FAILED, reason: "sha256 不匹配" });
		await report("agent-downloading", { state: AgentUpdateState.DOWNLOADING });

		await page.goto("/agents");
		const status = (name: string) => header(page, name).locator("[data-status]");
		await expect(status("agent-current")).toHaveText("在线");
		await expect(header(page, "agent-current")).toContainText("2.0.0");
		await expect(header(page, "agent-current")).not.toContainText("控制面 2.0.0");
		await expect(status("agent-old")).toHaveText("版本不一致");
		await expect(header(page, "agent-old")).toContainText("1.0.0");
		await expect(header(page, "agent-old")).toContainText("控制面 2.0.0");
		await expect(status("agent-waiting")).toHaveText("更新中");
		await expect(header(page, "agent-waiting")).toContainText("等待 2 个任务结束");
		await expect(status("agent-manual")).toHaveText("需要手动升级");
		await expect(header(page, "agent-manual")).toContainText("已指定 --no-auto-update，不自动更新");
		await expect(status("agent-failed")).toHaveText("更新失败");
		await expect(header(page, "agent-failed")).toContainText("sha256 不匹配");
		await expect(header(page, "agent-failed")).toContainText("1.0.0");
		await expect(header(page, "agent-failed")).toContainText("控制面 2.0.0");
		await expect(status("agent-downloading")).toHaveText("更新中");
		await expect(header(page, "agent-downloading")).toContainText("下载新版本");
		// 「立即更新」放在头部右侧，只给确实在更新流程中（下载中、等待任务结束）的 Agent：
		// 更新失败、需要手动升级、没有上报更新状态的旧 Agent 都没有。
		const updateNow = (name: string) =>
			header(page, name).getByRole("button", { name: "立即更新" });
		await expect(updateNow("agent-waiting")).toBeVisible();
		await expect(updateNow("agent-downloading")).toBeVisible();
		await expect(updateNow("agent-old")).toHaveCount(0);
		await expect(updateNow("agent-failed")).toHaveCount(0);
		await expect(updateNow("agent-current")).toHaveCount(0);
		await expect(updateNow("agent-manual")).toHaveCount(0);
		// 状态和告警在同一行（头部不换行成几块）。按各元素的竖直中线比：按 8px 分桶的写法在页面上方的版面一变、
		// 中线跨过桶边界时会误报。
		const middlesOf = (selector: string) =>
			header(page, "agent-waiting")
				.locator(selector)
				.evaluateAll((all) =>
					all.map((el) => {
						const box = el.getBoundingClientRect();
						return box.top + box.height / 2;
					}),
				);
		const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
		// 默认视口 1920×1080 落在 2xl：机架是两列网格，每张卡约 790 宽，右侧的管理按钮组放不进第一行、折到第二行
		// （AgentRack 头部 flex-wrap 的预期，Wave 3D-1 的两列机架）。状态、名称、版本、告警仍在同一行，四个按钮彼此也同一行。
		expect(spread(await middlesOf("[data-status], h2"))).toBeLessThan(8);
		const buttons = await middlesOf("button");
		expect(buttons.length).toBeGreaterThan(0);
		expect(spread(buttons)).toBeLessThan(8);
		// 单列布局（1440 宽）下整个头部连按钮都在同一行：原来的「头部是一行」在这里仍然成立。
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect
			.poll(async () => spread(await middlesOf("[data-status], h2, button")))
			.toBeLessThan(8);
	});

	test("立即更新是管理操作：只读成员看不到（按页面所在项目的范围，#499）", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		const agent = await connectAgent({ name: "agent-waiting", agentVersion: "1.0.0" });
		agent.send({
			case: "heartbeat",
			value: {
				runningTasks: [],
				update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 1 },
			},
		});
		await agent.sync();
		await context.clearCookies();
		await signInAs(context, controlPlane, { login: "viewer", role: "read_only" });
		await page.goto("/p/default/agents");
		await expect(header(page, "agent-waiting").locator("[data-status]")).toHaveText("更新中");
		await expect(
			header(page, "agent-waiting").getByRole("button", { name: "立即更新" }),
		).toHaveCount(0);
	});

	test("立即更新：确认框列出会被终止的任务；取消不产生影响，确认后状态变为替换中", async ({
		page,
		controlPlane,
		connectAgent,
	}) => {
		await publishPackage(controlPlane);
		const current = await connectAgent({ name: "agent-a", slots: 2 });
		const named = scenarioUsing("agent-a");
		const first = await triggerRun(
			controlPlane,
			await createScenario(controlPlane, "巡检", {
				...named,
				nodes: named.nodes.map((n) => (n.id === "ping" ? { ...n, display_name: "探测主机" } : n)),
			}),
		);
		const second = await triggerRun(
			controlPlane,
			await createScenario(controlPlane, "拨测", scenarioUsing("agent-a")),
		);
		const held = [await current.nextAssign(), await current.nextAssign()];
		// 控制面升级后，旧版本 Agent 带着手上的任务重新连上，等它们结束。
		await current.disconnect();
		const old = await connectAgent({
			name: "agent-a",
			agentVersion: "1.0.0",
			slots: 2,
			runningTasks: held.map((t) => ({ taskId: t.taskId, attempt: t.attempt, started: true })),
		});
		old.send({
			case: "heartbeat",
			value: {
				runningTasks: [],
				update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 2 },
			},
		});
		await old.sync();

		await page.goto("/agents");
		const top = header(page, "agent-a");
		await expect(top).toContainText("等待 2 个任务结束");
		// 机架里这两个任务各占一格，槽位占满没有空闲条。
		await expect(slotCells(page, "agent-a")).toHaveCount(2);
		const open = async () => {
			await top.getByRole("button", { name: "立即更新" }).click();
			const dialog = page.getByRole("dialog", { name: "立即更新 agent-a？" });
			await expect(dialog).toBeVisible();
			return dialog;
		};

		// 确认框列出会被终止的任务。
		let dialog = await open();
		const terminated = dialog.getByRole("list", { name: "会被终止的任务" }).getByRole("listitem");
		await expect(terminated).toHaveCount(2);
		// 有显示名称的节点写成「显示名称（节点 ID）」，没有的只写节点 ID。
		await expect(terminated.nth(0)).toContainText("探测主机（ping）");
		await expect(terminated.nth(0)).toContainText(first.slice(0, 8));
		await expect(terminated.nth(1)).toContainText("ping");
		await expect(terminated.nth(1)).not.toContainText("（");
		await expect(terminated.nth(1)).toContainText(second.slice(0, 8));
		await expect(dialog).toContainText("agent_lost");
		await expect(dialog).toContainText("2.0.0");
		// 取消：任务照常运行，Agent 没有收到指令。
		await dialog.getByRole("button", { name: "取消" }).click();
		await expect(dialog).toBeHidden();
		await old.sync();
		expect(old.received.some((m) => m.body.case === "updateNow")).toBe(false);
		const runStatus = async (runId: string) => {
			const res = await controlPlane.fetch(`/runs/${runId}`);
			return ((await res.json()) as { status: string }).status;
		};
		expect(await runStatus(first)).toBe("running");
		expect(await runStatus(second)).toBe("running");
		await expect(top).toContainText("等待 2 个任务结束");

		// 确认：Agent 收到指令，任务以 agent_lost 失败；Agent 上报替换中。
		dialog = await open();
		await dialog.getByRole("button", { name: "立即更新" }).click();
		await expect(dialog).toBeHidden();
		await old.next("updateNow");
		// 没有配置重试：节点以 agent_lost 失败，运行失败。
		await expect.poll(() => runStatus(first)).toBe("failed");
		old.send({
			case: "heartbeat",
			value: { runningTasks: [], update: { state: AgentUpdateState.REPLACING } },
		});
		await old.sync();
		// 确认后的刷新可能早于这次心跳，下一次轮询（5 秒）又和断言超时打平：重新加载，不依赖轮询时机。
		await page.reload();
		await expect(top).toContainText("更新中替换并重新启动");
		await expect(top.getByRole("button", { name: "立即更新" })).toHaveCount(0);
	});

	test("新版本连续启动失败、恢复旧版本后显示「更新失败」及原因", async ({ page, connectAgent }) => {
		const reason =
			"新版本 2.0.0 连续 3 次启动失败（退出，或连上控制面后握手失败），已恢复到 1.0.0；控制面换成其他版本之前不再自动尝试";
		const agent = await connectAgent({ name: "agent-rolled-back", agentVersion: "1.0.0" });
		agent.send({
			case: "heartbeat",
			value: { runningTasks: [], update: { state: AgentUpdateState.FAILED, reason } },
		});
		await agent.sync();

		await page.goto("/agents");
		const top = header(page, "agent-rolled-back");
		await expect(top.locator("[data-status]")).toHaveText("更新失败");
		await expect(top).toContainText(reason);
		await expect(top).toContainText("1.0.0");
		await expect(top).toContainText("控制面 2.0.0");
	});
});

test("立即更新失败时，原因写在确认框里，不发通知", async ({ page, connectAgent }) => {
	const agent = await connectAgent({
		name: "agent-waiting",
		agentVersion: "1.2.2",
		os: "linux",
		arch: "x86_64",
	});
	agent.send({
		case: "heartbeat",
		value: {
			runningTasks: [],
			update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 2 },
		},
	});
	await agent.sync();
	await page.route("**/api/projects/default/agents/agent-waiting/update-now", (route) =>
		route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "unavailable", message: "Agent 没有应答" } }),
		}),
	);
	await page.goto("/agents");
	await page.getByRole("button", { name: "立即更新" }).click();
	const dialog = page.getByRole("dialog", { name: /立即更新/ });
	await dialog.getByRole("button", { name: "立即更新" }).click();
	await expect(dialog.getByRole("alert")).toHaveText("立即更新失败：Agent 没有应答");
	await expect(dialog).toBeVisible();
	await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});
