import { actAs } from "../../server/test/support/credentials.js";
import { expect, test } from "./fixtures";
import { advance, runDocument as document } from "./run-records";
import {
	createScenario,
	expectFocusVisible,
	holdApi,
	publishPackage,
	scenarioUsing,
	triggerRun,
} from "./support";

// 运行记录页：进行中的运行是卡片，历史运行是表格。

const MINUTE = 60_000;

test("进行中的运行显示为卡片：场景、版本、时长、各链进度、失败的子流程、当前节点与进度", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "日终数据处理", document({ subflow: true }));
	const runId = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	const tasks = [await agent.nextAssign(), await agent.nextAssign()];
	const verify = tasks.find((t) => t.nodeId === "verify");
	const probe = tasks.find((t) => t.nodeId === "probe");
	if (!verify || !probe) throw new Error("没有派发 verify 与 probe");
	agent.progress(verify, 3, 10);
	await agent.fail(probe);
	// 时长按控制面时间算：推进控制面时钟（带心跳，任务租约不会过期），浏览器时间不动。
	await advance(clock, agent, 5 * MINUTE + 3_000);

	await page.goto("/runs");
	const card = page.getByRole("article", { name: `运行 ${runId.slice(0, 8)}` });
	await expect(card).toContainText("日终数据处理");
	await expect(card).toContainText("v1");
	await expect(card).toContainText("5m 03s");
	await expect(card).toContainText("tester 触发");
	await expect(card).toContainText("子流程 sub 失败");
	await expect(card.getByRole("img", { name: "主链 3/4" })).toBeVisible();
	await expect(card.getByRole("img", { name: "子流程 sub 1/2" })).toBeVisible();
	await expect(card.getByRole("listitem")).toHaveText([/verify.*执行中.*3 \/ 10/]);

	await card.getByRole("link", { name: "打开运行监控" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}(\\?|$)`));
});

test("历史运行显示为表格：编号、场景、状态与失败节点、进度、版本、触发人、开始时间、耗时", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "撮合压测", document());
	const ok = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	const verify = await agent.nextAssign();
	await advance(clock, agent, 90_000);
	await agent.succeed(verify);
	clock.advance(MINUTE);
	const failed = await triggerRun(controlPlane, scenario);
	await agent.fail(await agent.nextAssign());

	await page.goto("/runs");
	const table = page.getByRole("table", { name: "历史运行" });
	await expect(
		table.getByRole("row", { name: new RegExp(ok.slice(0, 8)) }).getByRole("cell"),
	).toHaveText([ok.slice(0, 8), "撮合压测", "成功", "", "v1", "tester", "01-01 08:00", "1m 30s"]);
	const failedRow = table.getByRole("row", { name: new RegExp(failed.slice(0, 8)) });
	// 状态单元格两行：状态，下面是失败原因的一行（#812，假 Agent 报的失败信息）。
	const failedStatus = failedRow.getByRole("cell").nth(2);
	await expect(failedStatus.locator("[data-status]")).toHaveText("失败 · check");
	await expect(failedStatus.locator("[data-failure-reason]")).toHaveText("boom");
	// 入口成功、check 失败、最后一个节点被跳过：被跳过的不算已完成，单独计数。
	await expect(failedRow.getByRole("img", { name: "主链 1/3，跳过 1" })).toBeVisible();
	// 从新到旧。
	await expect(table.getByRole("row").nth(1)).toContainText(failed.slice(0, 8));

	await failedRow.click();
	await expect(page).toHaveURL(new RegExp(`/runs/${failed}(\\?|$)`));
});

test("按状态、场景、编号或触发人筛选，筛选条件放在地址里", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const checkout = await createScenario(controlPlane, "结账回归", document());
	const login = await createScenario(controlPlane, "登录巡检", document());
	const failed = await triggerRun(controlPlane, checkout);
	await agent.fail(await agent.nextAssign());
	const running = await triggerRun(controlPlane, login);
	await agent.nextAssign();
	const other = await triggerRun(controlPlane, login);
	await agent.nextAssign();

	await page.goto("/runs");
	const history = page.getByRole("table", { name: "历史运行" });
	const cards = page.getByRole("article");
	await expect(cards).toHaveCount(2);
	await expect(history.getByRole("row")).toHaveCount(2);

	const status = page.getByRole("group", { name: "状态" });
	await expect(status.getByRole("button", { name: "运行中 2" })).toBeVisible();
	// 四个状态都给计数，0 也写（#812）。
	await expect(status.getByRole("button", { name: "失败 1" })).toBeVisible();
	await expect(status.getByRole("button", { name: "成功 0" })).toBeVisible();
	await expect(status.getByRole("button", { name: "已取消 0" })).toBeVisible();
	await status.getByRole("button", { name: /失败/ }).click();
	await expect(page).toHaveURL(/status=failed/);
	await expect(cards).toHaveCount(0);
	await expect(history.getByRole("row")).toHaveCount(2);
	await expect(history).toContainText(failed.slice(0, 8));

	await status.getByRole("button", { name: "全部" }).click();
	await page.getByRole("combobox", { name: "场景" }).selectOption({ label: "登录巡检" });
	await expect(page).toHaveURL(new RegExp(`scenario=${login}`));
	await expect(cards).toHaveCount(2);
	await expect(history).toHaveCount(0);

	await page.getByRole("searchbox", { name: "搜索运行编号或触发人" }).fill(running.slice(0, 6));
	await expect(cards).toHaveCount(1);
	await expect(cards.first()).toContainText(running.slice(0, 8));
	// 全是数字的关键字在地址里按 JSON 字符串编码（带引号），所以只检查包含。
	await expect.poll(() => new URL(page.url()).searchParams.get("q")).toContain(running.slice(0, 6));

	await page.reload();
	await expect(cards).toHaveCount(1);
	await expect(page.getByRole("searchbox", { name: "搜索运行编号或触发人" })).toHaveValue(
		running.slice(0, 6),
	);

	await page.getByRole("searchbox", { name: "搜索运行编号或触发人" }).fill("nobody");
	await expect(page.getByRole("region", { name: "没有符合条件的运行" })).toBeVisible();
	expect(other).not.toBe(running);
});

test("地址里的关键字被清掉时搜索框跟着清空，不会把旧关键字写回地址", async ({ page }) => {
	await page.goto("/runs");
	const box = page.getByRole("searchbox", { name: "搜索运行编号或触发人" });
	await box.fill("nobody");
	await expect(page).toHaveURL(/q=nobody/);

	await page
		.getByRole("navigation", { name: "主导航" })
		.getByRole("link", { name: /运行记录/ })
		.click();
	await expect(box).toHaveValue("");
	// 等过防抖时间：地址里不会再出现旧关键字。
	// biome-ignore lint/plugin/e2e-fixed-wait: 断言的是没有发生的事：过了搜索的防抖时间（250 毫秒）旧关键字没有被写回地址
	await page.waitForTimeout(600);
	expect(new URL(page.url()).searchParams.get("q")).toBeNull();
	await expect(box).toHaveValue("");
});

test("实时更新：运行结束后从卡片移到历史表格", async ({ page, controlPlane, connectAgent }) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const runId = await triggerRun(controlPlane, scenario);
	const check = await agent.nextAssign();

	await page.goto("/runs");
	const card = page.getByRole("article", { name: `运行 ${runId.slice(0, 8)}` });
	await expect(card.getByRole("listitem")).toHaveText([/check/]);

	await agent.succeed(check);
	await expect(card.getByRole("listitem")).toHaveText([/verify/]);
	await agent.succeed(await agent.nextAssign());
	await expect(card).toHaveCount(0);
	await expect(
		page
			.getByRole("table", { name: "历史运行" })
			.getByRole("row", { name: new RegExp(runId.slice(0, 8)) }),
	).toContainText("成功");
});

test("取消运行：确认框列出影响、点「取消运行」确认，运行进入取消中；Esc 关闭确认框时焦点回到按钮", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const runId = await triggerRun(controlPlane, scenario);
	await agent.nextAssign();

	await page.goto("/runs");
	const card = page.getByRole("article", { name: `运行 ${runId.slice(0, 8)}` });
	const cancel = card.getByRole("button", { name: "取消运行" });
	await expect(cancel).toHaveAttribute("data-variant", "ghost");
	await expect(card.getByRole("link", { name: "打开运行监控" })).toBeVisible();
	await cancel.click();
	const dialog = page.getByRole("dialog", { name: `取消运行 ${runId.slice(0, 8)}？` });
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(cancel).toBeFocused();

	await cancel.click();
	await expect(dialog.getByRole("list", { name: "取消的影响" })).toContainText("check");
	await expect(dialog.getByRole("list", { name: "取消的影响" })).not.toContainText("0 个");
	await expect(dialog.getByRole("list", { name: "取消的影响" })).not.toContainText("always");
	// 打开时焦点在「继续运行」（安全的默认项），点「取消运行」确认。
	await expect(dialog.getByRole("button", { name: "继续运行" })).toBeFocused();
	await dialog.getByRole("button", { name: "取消运行" }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByText("已请求取消运行")).toBeVisible();
	await expect(card).toContainText("取消中");
	await expect(card.getByRole("button", { name: "强制终止" })).toBeVisible();
	expect((await agent.nextCancel()).force).toBe(false);
});

test("没有运行时显示空状态，加载时显示骨架", async ({ page }) => {
	const { release } = await holdApi(page, "/projects/default/runs**");
	await page.goto("/runs");
	await expect(page.getByRole("status", { name: "加载中" })).toBeVisible();
	release();
	const empty = page.getByRole("region", { name: "没有运行记录" });
	await expect(empty).toBeVisible();
	await empty.getByRole("link", { name: "去场景编排" }).click();
	await expect(page).toHaveURL("/p/default/orchestrations");
});

test("列表页的键盘：/ 聚焦搜索框，↓ 与 J / K 从进行中的卡片走到历史表格的行，Enter 进入监控页", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const done = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());
	const live = await triggerRun(controlPlane, scenario);
	await agent.nextAssign();

	await page.goto("/runs");
	const card = page.getByRole("article", { name: `运行 ${live.slice(0, 8)}` });
	const row = page
		.getByRole("table", { name: "历史运行" })
		.getByRole("row", { name: new RegExp(done.slice(0, 8)) });
	await expect(card).toBeVisible();
	await expect(row).toBeVisible();

	await page.keyboard.press("/");
	await expect(page.getByRole("searchbox", { name: "搜索运行编号或触发人" })).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expectFocusVisible(card.getByRole("link", { name: "打开运行监控" }));
	await page.keyboard.press("j");
	await expectFocusVisible(row.getByRole("link", { name: done.slice(0, 8) }));
	await page.keyboard.press("k");
	await expectFocusVisible(card.getByRole("link", { name: "打开运行监控" }));
	await page.keyboard.press("j");
	await page.keyboard.press("j");
	await expectFocusVisible(row.getByRole("link", { name: done.slice(0, 8) }));
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(new RegExp(`/runs/${done}(\\?|$)`));
});

test("历史运行表：场景列按内容定宽，最宽 20rem（太长时截断，悬停显示全文）；状态列吃掉多出来的宽度，其余列按内容收紧（#812）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const longName = `撮合压测 · 高并发下单 · A 环境 · ${"很长的名称".repeat(14)}`;
	const scenario = await createScenario(controlPlane, longName, document());
	await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());

	const columns = async (width: number) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/runs");
		const table = page.getByRole("table", { name: "历史运行" });
		await expect(table.getByRole("row")).toHaveCount(2);
		return table
			.getByRole("columnheader")
			.evaluateAll((all) => all.map((th) => Math.round(th.getBoundingClientRect().width)));
	};
	const narrow = await columns(1280);
	const wide = await columns(1920);
	// 状态列（第 3 列）吃掉多出来的宽度，别的列宽度不随窗口变。
	// Iris 内容区最大宽 1360（Iris SPEC 第 4.3 节）：1920 与 1280 之间内容宽只多出约 364px（加侧栏差异实测 379px），阈值取 300。
	expect(wide[2]).toBeGreaterThan((narrow[2] ?? 0) + 300);
	expect([...wide.slice(0, 2), ...wide.slice(3)]).toEqual([
		...narrow.slice(0, 2),
		...narrow.slice(3),
	]);
	// 场景列最宽 20rem（320px）加单元格左右各 16px 的内边距（SPEC 5.6：单元左右内边距 16；原来 12 是 344）。
	expect(narrow[1]).toBeLessThanOrEqual(352);

	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto("/runs");
	const name = page.locator('[data-slot="truncate"]').first();
	await expect(name).toHaveAttribute("data-truncated", "true");
	await name.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(longName);
});

test("失败的行下面一行是失败原因：错误信息的第一行，secret 值是掩码，不带堆栈；放不下时截断，悬停看这一行的全文（#812）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const SECRET = "fake-token-812-e2e";
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const base = document();
	const scenario = await createScenario(controlPlane, "带密钥的冒烟", {
		...base,
		nodes: base.nodes.map((n) =>
			n.id === "entry" ? { ...n, params: [{ name: "token", type: "string", secret: true }] } : n,
		),
	});
	const res = await controlPlane.fetch(`/orchestrations/${scenario}/runs`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: JSON.stringify({ params: { token: SECRET } }),
	});
	expect(res.status, await res.clone().text()).toBe(201);
	const tail = "后面还有很长的说明".repeat(30);
	await agent.fail(
		await agent.nextAssign(),
		`下单被拒：token=${SECRET} 无效，${tail}\nTraceback (most recent call last):\n  File "check.py", line 3`,
	);

	await page.goto("/runs");
	const row = page.getByRole("table", { name: "历史运行" }).getByRole("row").nth(1);
	const reason = row.locator("[data-failure-reason]");
	await expect(reason).toContainText("下单被拒：token=****** 无效");
	await expect(row).not.toContainText(SECRET);
	await expect(row).not.toContainText("Traceback");
	const line = reason.locator('[data-slot="truncate"]');
	await expect(line).toHaveAttribute("data-truncated", "true");
	await line.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(tail.slice(0, 40));
});

test("有子流程的运行：进度列每行方块前面写链名（主链、子流程名称）；只有主链一行时不写（#812）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const daily = await createScenario(controlPlane, "日终数据处理", document({ subflow: true }));
	const smoke = await createScenario(controlPlane, "冒烟", document());
	const withSubflow = await triggerRun(controlPlane, daily);
	await agent.succeed(await agent.nextAssign());
	// check 成功之后派发子流程：主链的 verify 和子流程的 probe 都派过来。
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());
	const mainOnly = await triggerRun(controlPlane, smoke);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());

	await page.goto("/runs");
	const table = page.getByRole("table", { name: "历史运行" });
	await expect(table.getByRole("row")).toHaveCount(3);
	const labelled = table.getByRole("row", { name: new RegExp(withSubflow.slice(0, 8)) });
	await expect(labelled.locator("[data-chain-label]")).toHaveText(["主链", "sub"]);
	// 进度列按内容收紧（fit）：链名要占住自己的宽度，不能被挤成 0 宽、也不截断这么短的名字。
	for (const label of await labelled.locator("[data-chain-label]").all()) {
		await expect(label).toBeVisible();
		await expect(label.locator('[data-truncated="true"]')).toHaveCount(0);
	}
	await expect(labelled.getByRole("img", { name: "子流程 sub 2/2" })).toBeVisible();
	const plain = table.getByRole("row", { name: new RegExp(mainOnly.slice(0, 8)) });
	await expect(plain.locator("[data-chain-label]")).toHaveCount(0);
});

test("进行中的卡片：运行的状态标签脉冲一处，当前节点的状态点静止，排队中的节点是灰色半实心圈（不是琥珀）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 1 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "排队的场景", scenarioUsing("agent-a"));
	const running = await triggerRun(controlPlane, scenario);
	await agent.nextAssign();
	const queued = await triggerRun(controlPlane, scenario);

	await page.goto("/runs");
	const runningCard = page.getByRole("article", { name: `运行 ${running.slice(0, 8)}` });
	const queuedCard = page.getByRole("article", { name: `运行 ${queued.slice(0, 8)}` });
	await expect(runningCard.getByRole("listitem")).toContainText("执行中");
	await expect(queuedCard.getByRole("listitem")).toContainText("排队中");

	await expect(runningCard.getByRole("listitem").locator("[data-status-dot]")).toHaveAttribute(
		"data-status-dot",
		"running",
	);
	await expect(queuedCard.getByRole("listitem").locator("[data-status-dot]")).toHaveAttribute(
		"data-status-dot",
		"queued",
	);
	const dots = (card: typeof runningCard) =>
		card.locator("li [data-status-dot]").evaluateAll((all) =>
			all.map((dot) => ({
				kind: dot.getAttribute("data-status-dot"),
				color: getComputedStyle(dot).color,
				pulses: dot.getAnimations({ subtree: true }).length,
			})),
		);
	const [queuedDot] = await dots(queuedCard);
	expect(queuedDot?.pulses).toBe(0);
	const grey = await page.evaluate(() => {
		const probe = window.document.createElement("i");
		probe.className = "text-queued";
		window.document.body.append(probe);
		const color = getComputedStyle(probe).color;
		probe.remove();
		return color;
	});
	expect(queuedDot?.color).toBe(grey);

	const pulses = await page.evaluate(
		() =>
			window.document
				.getAnimations()
				.filter((a) => a instanceof CSSAnimation && a.animationName === "status-pulse").length,
	);
	expect(pulses).toBe(2);
	expect((await dots(runningCard))[0]?.pulses).toBe(0);
});
