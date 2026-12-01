import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { PendingOperationView, SessionEventBody } from "@sfly/schema";
import { TestAccounts } from "../../server/test/support/credentials.js";
import { seedSession } from "../../server/test/support/sessions.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { signInAs } from "./agent-admin-support";
import { expect, test } from "./fixtures";
import { decide, setupPendingOperations as setup, submitSave } from "./pending-operations-support";
import { unsafeTextOn } from "./untrusted-support";

// 会话页的待批准的操作（#496）：会话令牌对没勾选的场景保存版本，控制面不执行、存成待批准的操作（202）。会话页右栏最上面的卡片写出
// 种类、原请求、越权的原因、谁发起；有权限的人点「批准」，控制面以他的身份执行，卡片变成执行成功；点「拒绝」变成已拒绝；没有范围的人
// 按钮不可用、写明缺什么；发起人已经没有权限时批准被拒（409），卡片写出控制面的说明。都是真的控制面，事件流推来的 `operation` 事件刷新卡片。
// 第 2 轮：按钮按会话所属项目里的范围判断（别的项目里的会话也是），不知道时不可用；卡片写这一条要做的几行（不含值）；查询参数只写名字。

/** 场景此刻的最新版本号。 */
async function headVersion(controlPlane: TestControlPlane, scenario: string): Promise<number> {
	const res = await controlPlane.fetch(`/orchestrations/${scenario}`);
	return ((await res.json()) as { head_version: number }).head_version;
}

/** 读不到我能进的项目时按钮下面写的。 */
const PROJECTS_FAILED = "读不到你在这个项目里的权限，暂时不能批准或拒绝：刷新页面重试";

const panel = (page: Page) => page.getByTestId("pending-operations");
const card = (page: Page, id: string) => page.locator(`[data-operation-card="${id}"]`);
const records = (page: Page) =>
	page.getByRole("list", { name: "会话的时间线" }).getByTestId("record-operation");

/** 数页面发出的批准、拒绝请求：按钮不可用时点了不该发。 */
function countDecisions(page: Page): () => number {
	let count = 0;
	page.on("request", (request) => {
		if (/\/operations\/[^/]+\/(approve|reject)$/.test(new URL(request.url()).pathname)) count++;
	});
	return () => count;
}

/** 两个按钮都不可用、读屏读得到 `reason`；强点一下也不发请求（数到的批准、拒绝请求是 0，不只是状态还是待批准）。 */
async function expectBlocked(page: Page, id: string, reason: string, decisions: () => number) {
	const one = card(page, id);
	for (const verb of ["approve", "reject"]) {
		const button = one.getByTestId(`pending-operation-${verb}`);
		await expect(button).toHaveAttribute("aria-disabled", "true");
		await expect(button).toHaveAccessibleDescription(reason);
	}
	await expect(one.getByTestId("pending-operation-no-scope")).toHaveText(reason);
	await one.getByTestId("pending-operation-approve").click({ force: true });
	await one.getByTestId("pending-operation-reject").click({ force: true });
	// biome-ignore lint/plugin/e2e-fixed-wait: 确认请求没有发出：点击的处理函数里同步发起，真要发早就发了，等一小会儿只为让「没有」站得住。
	await page.waitForTimeout(300);
	expect(decisions()).toBe(0);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
}

test("看到待批准的操作：种类、原请求（场景 ID 链到场景页）、原因、谁发起；批准之后执行成功，时间线上有两行记录", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
	await expect(one.getByTestId("pending-operation-kind")).toHaveText("改动勾选范围以外的场景");
	// 路径里的场景 ID 写前 8 位、链到场景页；完整的路径在悬停提示里。
	const request = one.getByTestId("pending-operation-request");
	await expect(request).toContainText(`POST /orchestrations/${scenario.slice(0, 8)}…/versions`);
	await expect(request).toHaveAttribute("title", `POST /orchestrations/${scenario}/versions`);
	await expect(request.getByRole("link")).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${scenario}`,
	);
	await expect(one.getByTestId("pending-operation-reason")).toContainText("越权的原因：");
	await expect(one.getByTestId("pending-operation-requested")).toHaveText("小编 发起");
	await expect(page.getByTestId("pending-operations-count")).toContainText("1 条待批准");
	await expect(records(page)).toHaveCount(1);
	await expect(records(page).first()).toContainText("待批准的操作：改动勾选范围以外的场景");

	await one.getByTestId("pending-operation-approve").click();
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已批准，执行成功");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("tester 批准");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("HTTP 201");
	await expect(one.getByTestId("pending-operation-approve")).toHaveCount(0);
	await expect(page.getByTestId("pending-operations-count")).toHaveCount(0);
	// 按钮随处理消失，焦点交给这张卡片，不落在 body 上。
	await expect(one).toBeFocused();
	// 时间线上：新建一行、执行成功一行（「正在执行」不单独一行）。
	await expect(records(page)).toHaveCount(2);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "succeeded");
	// 控制面以批准人的身份保存了第 2 版。
	expect(await headVersion(controlPlane, scenario)).toBe(2);
});

test("拒绝：不执行，卡片变成已拒绝，写谁拒绝的", async ({ page, controlPlane }) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await one.getByTestId("pending-operation-reject").click();
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已拒绝");
	await expect(one.getByTestId("pending-operation-decided")).toContainText("tester 拒绝");
	await expect(one.getByTestId("pending-operation-reject")).toHaveCount(0);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "rejected");
	expect(await headVersion(controlPlane, scenario)).toBe(1);
});

test("页面开着时助手又越权一次、别人在别处批准：卡片由事件流推来，不用刷新；待批准的排在前面", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const first = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	await card(page, first.id).getByTestId("pending-operation-reject").click();
	await expect(card(page, first.id)).toHaveAttribute("data-status", "rejected");

	const second = await submitSave(controlPlane, token, scenario);
	await expect(card(page, second.id)).toHaveAttribute("data-status", "pending");
	const order = await panel(page)
		.getByTestId("pending-operation")
		.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-operation-card")));
	expect(order).toEqual([second.id, first.id]);

	// 别人在别处批准了它：卡片跟着变，按钮消失。
	await decide(controlPlane, session, second.id, "approve");
	await expect(card(page, second.id)).toHaveAttribute("data-status", "succeeded");
	await expect(card(page, second.id).getByTestId("pending-operation-approve")).toHaveCount(0);
});

test("没有「编辑」范围的人：卡片照样看得到，按钮不可用并写明缺什么", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.context().clearCookies();
	await signInAs(page.context(), controlPlane, { login: "ops_reader", role: "read_only" });
	const decisions = countDecisions(page);
	await page.goto(`/sessions/${session}`);
	await expect(card(page, operation.id).getByTestId("pending-operation-status")).toHaveText(
		"待批准",
	);
	await expectBlocked(page, operation.id, "你没有「编辑」范围，不能批准或拒绝这一条", decisions);
});

test("别的项目里的会话：按当前用户在那个项目里的范围——在默认项目里是编辑者、在会话的项目里只读，按钮不可用，点了不发请求", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane, "beta");
	const operation = await submitSave(controlPlane, token, scenario);
	// 先看有范围的人（测试控制面默认的用户是平台管理员，在每个项目里都有全部范围）：别的项目里的会话照样能批准，不是一律不可用。
	await page.goto(`/sessions/${session}`);
	await expect(
		card(page, operation.id).getByTestId("pending-operation-approve"),
	).not.toHaveAttribute("aria-disabled", "true");
	await expect(card(page, operation.id).getByTestId("pending-operation-no-scope")).toHaveCount(0);

	await page.context().clearCookies();
	// 默认项目里是编辑者（`CurrentUser.scopes` 里有「编辑」），会话所在的 beta 里只读。
	await signInAs(page.context(), controlPlane, { login: "beta_reader", role: "editor" });
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.member("beta", await accounts.userNamed("beta_reader"), "read_only");
	} finally {
		await accounts.close();
	}
	const decisions = countDecisions(page);
	await page.goto(`/sessions/${session}`);
	await expect(card(page, operation.id).getByTestId("pending-operation-status")).toHaveText(
		"待批准",
	);
	await expectBlocked(page, operation.id, "你没有「编辑」范围，不能批准或拒绝这一条", decisions);
});

test("读不到我能进的项目（不知道当前用户在会话的项目里的范围）：按钮不可用，写「还不知道」，点了不发请求", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.route("**/api/projects", (route) =>
		route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "internal", message: "控制面出错了" } }),
		}),
	);
	const decisions = countDecisions(page);
	await page.goto(`/sessions/${session}`);
	await expect(card(page, operation.id).getByTestId("pending-operation-status")).toHaveText(
		"待批准",
	);
	await expectBlocked(page, operation.id, PROJECTS_FAILED, decisions);
});

test("我能进的项目先读成功、之后刷新失败（缓存里还有上次的范围）：按钮不可用，写读不到，点了不发请求", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	const decisions = countDecisions(page);
	await page.goto(`/sessions/${session}`);
	const approve = card(page, operation.id).getByTestId("pending-operation-approve");
	await expect(approve).not.toHaveAttribute("aria-disabled", "true");
	await page.route("**/api/projects", (route) =>
		route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "internal", message: "控制面出错了" } }),
		}),
	);
	// 页面重新可见时 react-query 重新读：这一次（连同重试）都失败。
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await expectBlocked(page, operation.id, PROJECTS_FAILED, decisions);
});

test("原请求的查询参数只写名字，正文和悬停提示里都没有值；这一条要做的几行写在原请求下面，按别人写的文字显示", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	// 控制面存的路径没有查询参数、要做的几行由控制面算：在清单的响应里换上带查询参数的路径和几行，看卡片怎么写。
	const secret = "s3cret-value";
	await page.route(`**/api/sessions/${session}/operations*`, async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { operations: PendingOperationView[] };
		for (const item of body.operations) {
			item.path = `/orchestrations/${scenario}/versions?dry_run=1&token=${secret}&note=a%26b=${secret}`;
			item.summary = {
				state: "computed",
				lines: [
					[{ text: "改节点 " }, { member: "ping" }, { text: "：改 " }, { member: "inputs.host" }],
					// 成员写的名字开头是零宽连接符：单独一段经不可信文字的组件，标得出来（拼在「「」后面再检查就标不出来了）。
					[{ text: "运行预设「" }, { member: "\u200d测试环境\u202e" }, { text: "」" }],
				],
			};
		}
		await route.fulfill({ response, json: body });
	});
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	const request = one.getByTestId("pending-operation-request");
	await expect(request).toContainText(
		`POST /orchestrations/${scenario.slice(0, 8)}…/versions?dry_run&token&note`,
	);
	await expect(request).toHaveAttribute(
		"title",
		`POST /orchestrations/${scenario}/versions?dry_run&token&note`,
	);
	await expect(request).not.toContainText(secret);
	await expect(request.getByRole("link")).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${scenario}`,
	);
	const summary = one.getByRole("list", { name: "这一条要做的" });
	await expect(summary.getByRole("listitem")).toHaveText([
		"改节点 ping：改 inputs.host",
		// 零宽连接符、方向控制字符不原样留下（不可信文字的组件换成看得见的记号）。
		/^运行预设「.+测试环境.+」$/,
	]);
	const second = summary.getByRole("listitem").nth(1);
	await expect(second.getByRole("img", { name: "零宽连接符" })).toHaveCount(1);
	expect(await unsafeTextOn(page, summary)).toEqual([]);
	// 在原请求下面、越权的原因上面。
	const order = await one.evaluate((li) =>
		[...li.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid")),
	);
	expect(order.indexOf("pending-operation-summary")).toBe(
		order.indexOf("pending-operation-request") + 1,
	);
	expect(order.indexOf("pending-operation-reason")).toBe(
		order.indexOf("pending-operation-summary") + 1,
	);
	await expect(one).not.toContainText(secret);
});

test("这一条要做的：同一个场景两次改的地方不同，两张卡片的几行不同，都不含提交的值", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	// 一条只换默认 Agent，一条只改 ping 节点的 inputs.host。
	const agent = await submitSave(controlPlane, token, scenario, "agent-zeta");
	const host = await submitSave(controlPlane, token, scenario, "agent-a", "host-omega.example");
	await page.goto(`/sessions/${session}`);
	const lines = async (id: string) => {
		const summary = card(page, id).getByTestId("pending-operation-summary");
		await expect(summary).toBeVisible();
		return (await summary.getByRole("listitem").allTextContents()).join("\n");
	};
	const first = await lines(agent.id);
	const second = await lines(host.id);
	expect(first).not.toBe(second);
	for (const value of ["agent-zeta", "host-omega.example"]) {
		expect(first).not.toContain(value);
		expect(second).not.toContain(value);
	}
});

test("这一条要做的算不出来：卡片醒目写出来，按钮照常可用；没有摘要的不画这一块", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const unavailable = await submitSave(controlPlane, token, scenario, "agent-a", "h-1.example");
	const none = await submitSave(controlPlane, token, scenario, "agent-a", "h-2.example");
	// 控制面算得出这两条：在清单的响应里换成算不出来、没有。
	await page.route(`**/api/sessions/${session}/operations*`, async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { operations: PendingOperationView[] };
		for (const item of body.operations) {
			if (item.id === unavailable.id) {
				item.summary = { state: "unavailable", reason: "calculation_failed" };
			}
			if (item.id === none.id) item.summary = { state: "none" };
		}
		await route.fulfill({ response, json: body });
	});
	await page.goto(`/sessions/${session}`);
	const failed = card(page, unavailable.id);
	await expect(failed.getByTestId("pending-operation-summary-unavailable")).toHaveText(
		"这一条要做什么算不出来：请先看原请求和越权的原因，拿不准就拒绝或问发起人",
	);
	await expect(failed.getByTestId("pending-operation-approve")).not.toHaveAttribute(
		"aria-disabled",
		"true",
	);
	const empty = card(page, none.id);
	await expect(empty.getByTestId("pending-operation-status")).toHaveText("待批准");
	await expect(empty.getByTestId("pending-operation-summary")).toHaveCount(0);
	await expect(empty.getByTestId("pending-operation-summary-unavailable")).toHaveCount(0);
});

test("发起人已经没有权限：批准被拒（409），卡片写出控制面的说明，变成已作废", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token, editor } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	const one = card(page, operation.id);
	await expect(one.getByTestId("pending-operation-status")).toHaveText("待批准");
	const accounts = new TestAccounts(controlPlane.database.url);
	try {
		await accounts.member("default", editor, "read_only");
	} finally {
		await accounts.close();
	}
	await one.getByTestId("pending-operation-approve").click();
	await expect(one.getByRole("alert")).toContainText("没有批准成：发起人此刻已经没有「编辑」范围");
	await expect(one.getByTestId("pending-operation-status")).toHaveText("已作废");
	await expect(one.getByTestId("pending-operation-outcome")).toContainText(
		"发起人此刻已经没有「编辑」范围",
	);
	await expect(records(page).nth(1)).toHaveAttribute("data-status", "void");
	await expect(page.getByTestId("record-operation-outcome")).toContainText("操作作废");
});

test("时间线：转成待批准操作的命令（退出码 7，后面有新建的记录）不标出错；处理过之后新建那一行写「已提交」（#1084）", async ({
	page,
	controlPlane,
}) => {
	const operation = randomUUID();
	const record = (status: "pending" | "succeeded"): SessionEventBody => ({
		type: "operation",
		turn: 1,
		operation_id: operation,
		kind: "agent",
		status,
		method: "POST",
		path: "/orchestrations/x/runs",
		result_status: status === "succeeded" ? 201 : null,
		outcome: null,
	});
	const command = (call: string, title: string): SessionEventBody[] => [
		{ type: "tool_call", call_id: call, tool: "command", title },
		{
			type: "tool_result",
			call_id: call,
			is_error: true,
			text: "",
			truncated: false,
			exit_code: 7,
			duration_ms: 139,
		},
	];
	const id = await seedSession(controlPlane.database.url, {
		events: [
			{
				type: "user_message",
				message_id: randomUUID(),
				text: "跑一次",
				steer: false,
				author: "alice",
				author_user_id: null,
			},
			{ type: "turn_started", turn: 1 },
			...command("c1", "sfly run start 夜间回归"),
			record("pending"),
			// 另一条以 7 退出、后面没有新建记录的命令：照旧是出错。
			...command("c2", "exit 7"),
			record("succeeded"),
		],
	});
	await page.goto(`/sessions/${id}`);
	const rows = page.getByTestId("tool-row");
	await expect(rows.nth(0)).toHaveAttribute("data-state", "operation");
	await expect(rows.nth(0)).toContainText("转成待批准的操作 · 退出码 7 · 用时 139ms");
	await expect(rows.nth(0)).not.toContainText("出错");
	await expect(rows.nth(1)).toHaveAttribute("data-state", "error");
	await expect(rows.nth(1)).toContainText("出错 · 退出码 7");
	await expect(records(page)).toHaveCount(2);
	await expect(records(page).nth(0)).toContainText("已提交");
	await expect(records(page).nth(0)).not.toContainText("等人批准");
	await expect(records(page).nth(1)).toContainText("已批准，执行成功");
});

test("右栏：全部处理过时打开会话页收成一行「1 条已处理」，点开看卡片；刚在页面上批准的保持展开（#1084）", async ({
	page,
	controlPlane,
}) => {
	const { scenario, session, token } = await setup(controlPlane);
	const operation = await submitSave(controlPlane, token, scenario);
	await page.goto(`/sessions/${session}`);
	await card(page, operation.id).getByTestId("pending-operation-approve").click();
	await expect(card(page, operation.id).getByTestId("pending-operation-status")).toHaveText(
		"已批准，执行成功",
	);
	await page.reload();
	const toggle = panel(page).getByTestId("pending-operations-toggle");
	await expect(toggle).toHaveText("待批准的操作1 条已处理");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(card(page, operation.id)).toHaveCount(0);
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(card(page, operation.id).getByTestId("pending-operation-status")).toHaveText(
		"已批准，执行成功",
	);
});
