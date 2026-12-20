// Agent 管理页的凭据与账号生命周期：最近一次连接用的哪种凭据、停用、注销。

// 控制面版本固定为 1.2.3：与它一致的 Agent 才会被派任务（ADR 0014）。

import type { Page } from "@playwright/test";
import { setAgentDisabled, setAuthKind, signInAs } from "./agent-admin-support";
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

test.describe("凭据种类和停用（#492）", () => {
	test("最近一次连接用的凭据：Agent 自己的凭据什么都不写；共享令牌写「用共享令牌连接」并提示本版本起不再接受、换成 Agent 凭据；没有凭据告警本版本起不再接受（两种都是升级前留下的离线记录）；没记过的不写", async ({
		page,
		controlPlane,
		connectAgent,
	}) => {
		// 假 Agent 默认用 Agent 凭据连接（auth_kind 为 agent）；共享令牌和没有凭据在 #848 起连不上，只能造升级前留下的离线记录。
		const helloFor = (name: string) => ({ name, agentVersion: "1.2.3" });
		await connectAgent(helloFor("agent-own"));
		const shared = await connectAgent(helloFor("agent-shared"));
		const none = await connectAgent(helloFor("agent-none"));
		const unknown = await connectAgent(helloFor("agent-unknown"));
		await setAuthKind(controlPlane, shared, helloFor("agent-shared"), "shared");
		await setAuthKind(controlPlane, none, helloFor("agent-none"), "none");
		// 升级之前连接的 Agent 还没有记过它用的凭据：没有活连接的老登记，断开之后库里那一列才是准的。
		await setAuthKind(controlPlane, unknown, helloFor("agent-unknown"), null);

		await page.goto("/agents");
		await expect(header(page, "agent-shared")).toContainText(
			"用共享令牌连接 · 这个版本起不再接受，请换成这台 Agent 自己的凭据",
		);
		await expect(header(page, "agent-none")).toContainText(
			"没有凭据 · 这个版本起不再接受，请换成这台 Agent 自己的凭据",
		);
		// 共享令牌只是提示，没有凭据才是告警（颜色不同）。
		await expect(header(page, "agent-shared").getByText("用共享令牌连接")).not.toHaveClass(
			/text-warn-fg/,
		);
		await expect(header(page, "agent-none").getByText("没有凭据", { exact: true })).toHaveClass(
			/text-warn-fg/,
		);
		// 登录着的管理员在标题栏里还有「凭据」「停用」按钮：只看连接凭据的那几句。
		for (const name of ["agent-own", "agent-unknown"]) {
			for (const said of ["共享令牌", "没有凭据", "自己的凭据"]) {
				await expect(header(page, name)).not.toContainText(said);
			}
		}
	});

	test("已停用：状态写「已停用」和停用时间（不写离线），槽位不算空闲、不写占用；恢复、重新连上之后回到在线", async ({
		page,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		const hello = { name: "agent-off", agentVersion: "1.2.3", slots: 2 };
		const connected = await connectAgent(hello);
		await connectAgent({ name: "agent-on", agentVersion: "1.2.3", slots: 2 });
		// 没有凭据是升级前留下的记录（#848 起这种连接不再接受）：断开之后库里记着它，离线时告警这个版本起不再接受。
		await setAuthKind(controlPlane, connected, hello, "none");
		clock.advance(60_000);

		await page.goto("/agents");
		await expect(header(page, "agent-off").locator("[data-status]")).toHaveText("离线");
		await expect(header(page, "agent-off")).toContainText("没有凭据 · 这个版本起不再接受");

		// 管理员停用：断开的连接早已结束；页面按轮询更新。
		await setAgentDisabled(controlPlane, "agent-off", true);
		await expect(header(page, "agent-off").locator("[data-status]")).toHaveText("已停用", {
			timeout: 15_000,
		});
		await expect(header(page, "agent-off")).toContainText("停用于");
		await expect(header(page, "agent-off")).not.toContainText("离线");
		// 停用的 Agent 不写凭据提示：它带什么凭据都连不上。
		await expect(header(page, "agent-off")).not.toContainText("没有凭据");
		await expect(header(page, "agent-off")).not.toContainText("这个版本起不再接受");
		await expect(rack(page, "agent-off")).not.toContainText("占用");
		await expect(slotCells(page, "agent-off")).toHaveCount(0);
		// 别的 Agent 不受影响。
		await expect(header(page, "agent-on").locator("[data-status]")).toHaveText("在线");
		await expect(header(page, "agent-on")).not.toContainText("已停用");

		// 恢复之后它用 Agent 凭据重新连上：回到在线，停用的字样和凭据提示都消失。
		await setAgentDisabled(controlPlane, "agent-off", false);
		await connectAgent({ name: "agent-off", agentVersion: "1.2.3", slots: 2 });
		// 页面每 5 秒重新读一次 Agent 列表。
		await expect(header(page, "agent-off").locator("[data-status]")).toHaveText("在线", {
			timeout: 15_000,
		});
		await expect(header(page, "agent-off")).not.toContainText("停用于");
		await expect(header(page, "agent-off")).not.toContainText("没有凭据");
		await expect(slotCells(page, "agent-off")).toHaveCount(1);
	});
});

// 注销（#1272）：入口和「凭据」「停用」放一起，只有能管理的人看得到（同一个 `useCanAdminAgents`）。
test.describe("注销（#1272）", () => {
	/** 机架头部右侧的注销按钮（它的可访问名称带上 Agent 名字）。 */
	const deregisterButton = (page: Page, name: string) =>
		header(page, name).getByRole("button", { name: `注销 ${name}`, exact: true });

	test("确认框写清和停用的差别；取消之后 Agent 还在，确认之后从列表消失", async ({
		page,
		connectAgent,
	}) => {
		await connectAgent({ name: "agent-doomed", slots: 2 });
		await connectAgent({ name: "agent-kept", slots: 2 });
		await page.goto("/agents");
		await expect(rack(page, "agent-doomed")).toBeVisible();

		await deregisterButton(page, "agent-doomed").click();
		const dialog = page.getByRole("dialog", { name: /注销 agent-doomed/ });
		await expect(dialog).toBeVisible();
		// 和「停用」的差别逐条写：不可恢复、名字释放、历史保留、手上的任务按失联处理。
		await expect(dialog.locator('[data-slot="deregister-irreversible"]')).toContainText(
			"不可恢复：停用保留登记和凭据、随时可以恢复",
		);
		await expect(dialog.locator('[data-slot="deregister-name"]')).toContainText("名字立即释放");
		await expect(dialog.locator('[data-slot="deregister-history"]')).toContainText(
			"运行记录、事件和审计照常保留",
		);
		await expect(dialog.locator('[data-slot="deregister-task"]')).toHaveText(
			"它现在没有任务在执行。",
		);
		await expect(dialog.locator('[data-slot="deregister-reconnect"]')).toContainText(
			"原来的机器连不上，不会把名字登记回来",
		);

		// 取消：什么都不发生，重新读一次列表它还在。
		await dialog.getByRole("button", { name: "取消" }).click();
		await expect(dialog).toHaveCount(0);
		await expect(rack(page, "agent-doomed")).toBeVisible();
		await page.reload();
		await expect(rack(page, "agent-doomed")).toBeVisible();

		// 确认：从列表里消失（不做乐观更新，按重新读到的列表），别的 Agent 不受影响。
		await deregisterButton(page, "agent-doomed").click();
		await page.getByRole("dialog").getByRole("button", { name: "注销", exact: true }).click();
		await expect(rack(page, "agent-doomed")).toHaveCount(0);
		await expect(rack(page, "agent-kept")).toBeVisible();
		await page.reload();
		await expect(rack(page, "agent-doomed")).toHaveCount(0);
		await expect(rack(page, "agent-kept")).toBeVisible();
	});

	test("手上有任务时，确认框写它有几个任务在执行、这些任务会按失联处理", async ({
		page,
		controlPlane,
		connectAgent,
	}) => {
		await publishPackage(controlPlane);
		const agent = await connectAgent({
			name: "agent-doomed",
			slots: 1,
			installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
		});
		// 一个任务占着唯一的槽位，但它先不回报结果：确认框要写「有 N 个任务在执行」那支。
		const scenario = await createScenario(controlPlane, "巡检", scenarioUsing("agent-doomed"));
		await triggerRun(controlPlane, scenario);
		await agent.nextAssign();

		await page.goto("/agents");
		// 页面每 5 秒重新读一次 Agent 列表：读到这个任务占着槽位之后再打开确认框。
		await expect(rack(page, "agent-doomed")).toContainText("1 / 1 占用", { timeout: 15_000 });
		await deregisterButton(page, "agent-doomed").click();
		const dialog = page.getByRole("dialog", { name: /注销 agent-doomed/ });
		const task = dialog.locator('[data-slot="deregister-task"]');
		await expect(task).toContainText("它现在有 1 个任务在执行");
		await expect(task).toContainText("连接断开后这些任务按 Agent 失联处理");
		await expect(task).toContainText("agent_lost");
		await expect(task).toContainText("重试");

		// 取消：任务还在跑，Agent 还在。
		await dialog.getByRole("button", { name: "取消" }).click();
		await expect(dialog).toHaveCount(0);
		await expect(rack(page, "agent-doomed")).toBeVisible();
		await expect(rack(page, "agent-doomed")).toContainText("1 / 1 占用");
	});

	test("注销是管理操作：只读成员看不到（按页面所在项目的范围，#499）", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await connectAgent({ name: "agent-doomed", slots: 2 });
		await context.clearCookies();
		await signInAs(context, controlPlane, { login: "viewer", role: "read_only" });
		await page.goto("/p/default/agents");
		await expect(rack(page, "agent-doomed")).toBeVisible();
		await expect(deregisterButton(page, "agent-doomed")).toHaveCount(0);
		// 同一个范围来源：「凭据」「停用」也看不到。
		await expect(
			header(page, "agent-doomed").getByRole("button", { name: "agent-doomed 的凭据" }),
		).toHaveCount(0);
		await expect(
			header(page, "agent-doomed").getByRole("button", { name: "停用 agent-doomed" }),
		).toHaveCount(0);
	});
});
