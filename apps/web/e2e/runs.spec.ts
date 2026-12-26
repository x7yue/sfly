import type { Locator, Page } from "@playwright/test";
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

// 这里要看动效本身（脉冲、连线流动、过渡），不用配置里默认的「减少动效」。
test.use({ reducedMotion: "no-preference" });

// 运行记录页（04-C / 04-D）：单表（进行中与历史都在一张表里）、分页底卡、选中运行后的右侧详情面板。

const MINUTE = 60_000;

const table = (page: Page) => page.getByRole("table", { name: "历史运行" });
const rowOf = (page: Page, id: string): Locator =>
	table(page).getByRole("row", { name: new RegExp(id.slice(0, 8)) });
const panelOf = (page: Page, id: string): Locator =>
	page.getByRole("region", { name: `运行 #${id.slice(0, 8)} 详情` });

test("进行中的运行在单表里：场景、版本、状态胶囊、触发人、当前节点与进度；「监控」进入运行监控", async ({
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
	const row = rowOf(page, runId);
	await expect(row).toContainText("日终数据处理");
	await expect(row).toContainText("v1");
	await expect(row).toContainText("5m 03s");
	await expect(row).toContainText("tester");
	// 状态列只用状态胶囊。
	await expect(row.locator('[data-status="running"]').first()).toHaveText("运行中");
	// 当前节点列：节点名 + 状态 + 进度。
	const current = row.getByRole("cell").nth(7);
	await expect(current).toContainText("verify");
	await expect(current).toContainText("执行中");
	await expect(current).toContainText("3 / 10");

	await row.getByRole("link", { name: "监控" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}(\\?|$)`));
});

test("单表显示历史运行：运行号、场景、版本、状态胶囊、耗时、触发人、开始时间、当前节点、操作", async ({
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
	const okRow = rowOf(page, ok);
	await expect(okRow.getByRole("cell")).toHaveText([
		ok.slice(0, 8),
		"撮合压测",
		"v1",
		"成功",
		"1m 30s",
		"tester",
		"01-01 08:00",
		/节点全部通过|已完成/,
		"监控",
	]);
	const failedRow = rowOf(page, failed);
	await expect(failedRow.locator('[data-status="failed"]').first()).toHaveText("失败");
	// 当前节点列：失败的节点名；失败原因在属性里（04-D 面板里显示全文）。
	const current = failedRow.getByRole("cell").nth(7);
	await expect(current).toContainText("check");
	await expect(current.locator("[data-failure-reason]")).toHaveAttribute(
		"data-failure-reason",
		"boom",
	);
	// 从新到旧。
	await expect(table(page).getByRole("row").nth(1)).toContainText(failed.slice(0, 8));

	// 点整行打开右侧详情面板（04-D），不离开列表页。
	await failedRow.getByRole("cell").nth(1).click();
	await expect(panelOf(page, failed)).toBeVisible();
	await expect(failedRow).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(/\/runs(\?|$)/);
	await panelOf(page, failed).getByRole("link", { name: "打开运行监控" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${failed}(\\?|$)`));
});

test("按状态、场景、关键字和时间筛选，筛选条件放在地址里", async ({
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
	await triggerRun(controlPlane, login);
	await agent.nextAssign();

	await page.goto("/runs");
	await expect(table(page).getByRole("row")).toHaveCount(4);

	const status = page.getByRole("combobox", { name: "状态" });
	await status.selectOption("failed");
	await expect(page).toHaveURL(/status=failed/);
	await expect(table(page).getByRole("row")).toHaveCount(2);
	await expect(table(page)).toContainText(failed.slice(0, 8));

	await status.selectOption("");
	await page.getByRole("combobox", { name: "场景" }).selectOption({ label: "登录巡检" });
	await expect(page).toHaveURL(new RegExp(`scenario=${login}`));
	await expect(table(page).getByRole("row")).toHaveCount(3);
	await expect(table(page)).toContainText(running.slice(0, 8));
	await expect(table(page)).not.toContainText(failed.slice(0, 8));

	await page.getByRole("searchbox", { name: "搜索运行编号或触发人" }).fill(running.slice(0, 6));
	await expect(table(page).getByRole("row")).toHaveCount(2);
	await expect(table(page)).toContainText(running.slice(0, 8));
	// 全是数字的关键字在地址里按 JSON 字符串编码（带引号），所以只检查包含。
	await expect.poll(() => new URL(page.url()).searchParams.get("q")).toContain(running.slice(0, 6));

	await page.reload();
	await expect(table(page).getByRole("row")).toHaveCount(2);
	await expect(page.getByRole("searchbox", { name: "搜索运行编号或触发人" })).toHaveValue(
		running.slice(0, 6),
	);

	await page.getByRole("searchbox", { name: "搜索运行编号或触发人" }).fill("nobody");
	await expect(page.getByRole("region", { name: "没有匹配的运行" })).toBeVisible();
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

test("实时更新：运行中的行随轮询更新当前节点，结束后同一行显示成功", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const runId = await triggerRun(controlPlane, scenario);
	const check = await agent.nextAssign();

	await page.goto("/runs");
	const current = () => rowOf(page, runId).getByRole("cell").nth(7);
	await expect(current()).toContainText("check");

	await agent.succeed(check);
	await expect(current()).toContainText("verify");
	await agent.succeed(await agent.nextAssign());
	await expect(rowOf(page, runId).locator('[data-status="success"]').first()).toHaveText("成功");
	await expect(current()).toContainText(/节点全部通过|已完成/);
});

test("没有运行时显示空状态，加载时显示骨架", async ({ page }) => {
	const { release } = await holdApi(page, "/projects/default/runs**");
	await page.goto("/runs");
	await expect(page.getByRole("status", { name: "加载中" })).toBeVisible();
	release();
	const empty = page.getByRole("region", { name: "还没有运行记录" });
	await expect(empty).toBeVisible();
	await expect(empty).not.toContainText("暂无数据");
	await empty.getByRole("link", { name: "去场景编排" }).click();
	await expect(page).toHaveURL("/p/default/orchestrations");
});

test("列表页的键盘：/ 聚焦搜索框，↓ 与 J / K 在行间移动焦点，Enter 进入监控页", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const done = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());
	// 两次运行的开始时间错开：单表从新到旧排，先到的是后触发的运行中这一行。
	clock.advance(1_000);
	const live = await triggerRun(controlPlane, scenario);
	await agent.nextAssign();

	await page.goto("/runs");
	const liveLink = rowOf(page, live).getByRole("button", { name: live.slice(0, 8) });
	const doneLink = rowOf(page, done).getByRole("button", { name: done.slice(0, 8) });
	await expect(liveLink).toBeVisible();
	await expect(doneLink).toBeVisible();

	await page.keyboard.press("/");
	await expect(page.getByRole("searchbox", { name: "搜索运行编号或触发人" })).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expectFocusVisible(liveLink);
	await page.keyboard.press("j");
	await expectFocusVisible(doneLink);
	await page.keyboard.press("k");
	await expectFocusVisible(liveLink);
	await page.keyboard.press("j");
	await page.keyboard.press("j");
	await expectFocusVisible(doneLink);
	// Enter 选中所聚焦的运行（右侧诊断面板）；进入监控页走行尾的「监控」链接。
	await page.keyboard.press("Enter");
	await expect(panelOf(page, done)).toBeVisible();
	await expect(page).toHaveURL(/\/runs\?.*selected=/);
	await page.keyboard.press("Tab");
	const monitorLink = rowOf(page, done).getByRole("link", { name: "监控" });
	await expect(monitorLink).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(new RegExp(`/runs/${done}(\\?|$)`));
});

test("单表列宽：场景列最宽 15rem（太长时截断，悬停显示全文）；当前节点列吃掉多出来的宽度，其余列按内容收紧", async ({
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
		await expect(table(page).getByRole("row")).toHaveCount(2);
		return table(page)
			.getByRole("columnheader")
			.evaluateAll((all) => all.map((th) => Math.round(th.getBoundingClientRect().width)));
	};
	const narrow = await columns(1280);
	const wide = await columns(1920);
	// 当前节点列（第 8 列，index 7）吃掉多出来的宽度，别的列宽度不随窗口变。
	// Iris 内容区最大宽 1360：1920 与 1280 之间内容宽只多出约 364px（实测 379px），阈值取 300。
	expect(wide[7]).toBeGreaterThan((narrow[7] ?? 0) + 300);
	expect([...wide.slice(0, 7), wide[8]]).toEqual([...narrow.slice(0, 7), narrow[8]]);
	// 场景列最宽 15rem（240px）加单元格左右各 16px 的内边距（SPEC 5.6：单元左右内边距 16）。
	expect(narrow[1]).toBeLessThanOrEqual(272);

	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto("/runs");
	const name = page.locator('[data-slot="truncate"]').first();
	await expect(name).toHaveAttribute("data-truncated", "true");
	await name.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(longName);
});

test("1280 窄屏运行中行：当前节点的进度再多也不越出单元格，不压住右边的「监控」链接", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "压测运行", document());
	// 审计截图里那一行：触发人显示名很长（「映月验收 经 Claude Code」比短名宽一倍），把当前节点列挤到 ~127px。
	const longActor = "映月验收值班负责人（订单履约链路夜间告警与升级联系人）";
	const res = await controlPlane.fetch(`/orchestrations/${scenario}/runs`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs(longActor) },
		body: JSON.stringify({ params: {} }),
	});
	expect(res.status, await res.clone().text()).toBe(201);
	await agent.succeed(await agent.nextAssign());
	const verify = await agent.nextAssign();
	// 大数字进度：文字比 1280 下当前节点列宽出十来像素（审计里 4956 / 7200 压住了「监控」）。
	agent.progress(verify, 4956, 7200);

	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto("/runs");
	const row = table(page).getByRole("row").nth(1);
	await expect(row).toContainText(longActor);
	const current = row.getByRole("cell").nth(7);
	await expect(current).toContainText("verify");
	await expect(current).toContainText("执行中");
	await expect(current).toContainText("4956 / 7200");
	const link = row.getByRole("link", { name: "监控" });
	// 当前节点列在 1280 下确实被挤窄（不是测试数据太宽松）。
	const cellWidth = (await current.boundingBox())?.width ?? 0;
	expect(cellWidth).toBeLessThan(200);

	// 当前节点单元格里每一段文字实际画到的右缘都不许越过单元格右缘（被单元格里的 overflow 裁住算没越过）；
	// 「监控」链接的整块矩形在单元格右侧、不被压住。
	const geometry = await row.evaluate((tr) => {
		const cell = tr.querySelectorAll("td")[7] as HTMLElement;
		const cellBox = cell.getBoundingClientRect();
		let contentRight = cellBox.left;
		for (const el of [...cell.querySelectorAll("*")]) {
			for (const node of [...el.childNodes]) {
				if (node.nodeType !== Node.TEXT_NODE || !(node.textContent ?? "").trim()) continue;
				const range = window.document.createRange();
				range.selectNodeContents(node);
				const textBox = range.getBoundingClientRect();
				if (textBox.width === 0) continue;
				// 文字画到哪：没有裁切祖先时是文字本身的范围，有的话被最近的裁切框截住。
				let paintedRight = textBox.right;
				for (let a: HTMLElement | null = el as HTMLElement; a && a !== cell; a = a.parentElement) {
					const overflow = getComputedStyle(a).overflowX;
					if (overflow !== "visible") {
						paintedRight = Math.min(paintedRight, a.getBoundingClientRect().right);
						break;
					}
				}
				contentRight = Math.max(contentRight, paintedRight);
			}
		}
		const link = tr.querySelector('a[title="进入运行监控"]') as HTMLElement;
		const linkBox = link.getBoundingClientRect();
		return {
			cellRight: cellBox.right,
			contentRight,
			linkLeft: linkBox.left,
			linkRight: linkBox.right,
			linkVisible: linkBox.width > 0 && linkBox.height > 0,
		};
	});
	expect(geometry.linkVisible).toBe(true);
	expect(geometry.contentRight).toBeLessThanOrEqual(geometry.cellRight + 0.5);
	expect(geometry.linkLeft).toBeGreaterThanOrEqual(geometry.cellRight - 0.5);
	expect(geometry.linkRight).toBeLessThanOrEqual(1280);
	// 点击「监控」照常进入运行监控页（没被溢出的文字挡住）。
	const runId = (await row.getAttribute("data-run-id")) ?? "";
	await link.click();
	await expect(page).toHaveURL(new RegExp(`/runs/${runId}`));
});

test("失败原因：secret 值是掩码，不带堆栈；当前节点列带失败原因属性，详情面板显示全文", async ({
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
	const row = table(page).getByRole("row").nth(1);
	await expect(row).not.toContainText(SECRET);
	await expect(row).not.toContainText("Traceback");
	const reason = row.locator("[data-failure-reason]");
	const attr = (await reason.getAttribute("data-failure-reason")) ?? "";
	expect(attr).toContain("下单被拒：token=****** 无效");
	expect(attr).not.toContain(SECRET);
	expect(attr).not.toContain("Traceback");

	// 选中后右侧面板的摘要写失败原因全文（掩码、不带堆栈）。
	await row.getByRole("cell").nth(1).click();
	const panel = page.getByRole("region", { name: /详情$/ });
	await expect(panel).toContainText("下单被拒：token=****** 无效");
	await expect(panel).toContainText(tail.slice(0, 40));
	await expect(panel).not.toContainText(SECRET);
	await expect(panel).not.toContainText("Traceback");
});

test("有子流程的运行：失败在当前节点列写成「子流程 <名称> / 节点」", async ({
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
	const tasks = [await agent.nextAssign(), await agent.nextAssign()];
	const probe = tasks.find((t) => t.nodeId === "probe");
	const verify = tasks.find((t) => t.nodeId === "verify");
	if (!probe || !verify) throw new Error("没有派发 verify 与 probe");
	await agent.fail(probe);
	await agent.succeed(verify);
	const mainOnly = await triggerRun(controlPlane, smoke);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());

	await page.goto("/runs");
	await expect(table(page).getByRole("row")).toHaveCount(3);
	const labelled = rowOf(page, withSubflow).getByRole("cell").nth(7);
	await expect(labelled).toContainText("子流程 sub / probe");
	const plain = rowOf(page, mainOnly).getByRole("cell").nth(7);
	await expect(plain).toContainText(/节点全部通过|已完成/);
});

test("进行中的行：状态胶囊的圆点脉冲；排队中的节点在当前节点列写「排队中」", async ({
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
	const runningRow = rowOf(page, running);
	const queuedRow = rowOf(page, queued);
	const dot = runningRow.locator('[data-status="running"] [data-status-dot="running"]').first();
	await expect(dot).toHaveAttribute("data-status-dot", "running");
	// 排队中的运行：状态胶囊仍是「运行中」，当前节点列写节点的「排队中」。
	await expect(queuedRow.locator('[data-status="running"]').first()).toHaveText("运行中");
	await expect(queuedRow.getByRole("cell").nth(7)).toContainText("ping");
	await expect(queuedRow.getByRole("cell").nth(7)).toContainText("排队中");

	const pulses = await page.evaluate(
		() =>
			window.document
				.getAnimations()
				.filter((a) => a instanceof CSSAnimation && a.animationName === "status-pulse").length,
	);
	// 两行都是运行中：每行的状态胶囊一处脉冲（运行中、排队中）。
	expect(pulses).toBe(2);
});

test("分页底卡：每页 10 条，翻页写进地址并滚到表格顶部，筛选后回到第 1 页", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "巡检", document());
	const ids: string[] = [];
	for (let i = 0; i < 11; i++) {
		const id = await triggerRun(controlPlane, scenario);
		await agent.succeed(await agent.nextAssign());
		await agent.succeed(await agent.nextAssign());
		ids.push(id);
	}

	await page.goto("/runs");
	const nav = page.getByRole("navigation", { name: "分页" });
	await expect(nav).toContainText("共 11 条运行 · 每页 10 条 · 第 1–10 条");
	await expect(table(page).getByRole("row")).toHaveCount(11);
	await expect(nav.getByRole("button", { name: "上一页" })).toBeDisabled();
	await expect(nav.getByRole("button", { name: "下一页" })).toBeEnabled();
	await expect(nav.getByRole("button", { name: "1", exact: true })).toHaveAttribute(
		"aria-current",
		"page",
	);

	await nav.getByRole("button", { name: "下一页" }).click();
	await expect(page).toHaveURL(/page=2/);
	await expect(nav).toContainText("共 11 条运行 · 每页 10 条 · 第 11–11 条");
	await expect(table(page).getByRole("row")).toHaveCount(2);
	await expect(nav.getByRole("button", { name: "下一页" })).toBeDisabled();
	await expect(nav.getByRole("button", { name: "上一页" })).toBeEnabled();
	// 翻页后表格在视口里（第 2 页只剩一行，页面不再滚动，表格回到页头下方）。
	await expect(table(page)).toBeInViewport();
	const top = await table(page).evaluate((el) => el.getBoundingClientRect().top);
	expect(top).toBeGreaterThanOrEqual(0);

	// 换筛选回到第 1 页。
	await page.getByRole("combobox", { name: "状态" }).selectOption("success");
	await expect(page).not.toHaveURL(/page=2/);
	await expect(nav).toContainText("第 1–10 条");
});

test("04-D 详情面板：点行选中、键盘空格开关、Esc 与关闭按钮关面板并把焦点还回那一行，↑/↓ 换选中", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "混合压测", document());
	const ok = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());
	// 两次运行的开始时间错开：单表从新到旧排，失败的一行在前，↓ 从它移到成功的一行。
	clock.advance(1_000);
	const failed = await triggerRun(controlPlane, scenario);
	await agent.fail(await agent.nextAssign());

	await page.goto("/runs");
	const failedRow = rowOf(page, failed);
	const okRow = rowOf(page, ok);
	const failedLink = failedRow.getByRole("button", { name: failed.slice(0, 8) });

	// 点行（非链接）选中并打开面板；选中行有 aria-selected 和左侧 2px accent 竖条。
	await failedRow.getByRole("cell").nth(1).click();
	const panel = panelOf(page, failed);
	await expect(panel).toBeVisible();
	await expect(failedRow).toHaveAttribute("aria-selected", "true");
	await expect(okRow).toHaveAttribute("aria-selected", "false");
	await expect(panel.getByRole("img", { name: "失败" })).toBeVisible();
	await expect(panel).toContainText("失败于 check");
	await expect(panel).toContainText("boom");
	await expect(panel.getByRole("button", { name: "复制错误" })).toBeVisible();
	await expect(panel.getByRole("link", { name: "在画布中查看" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${scenario}`,
	);
	// 面板打开时左表收成 6 列（运行号、场景、状态、耗时、开始时间、监控），操作列不被挤掉。
	await expect(table(page).getByRole("columnheader")).toHaveCount(6);

	// Esc 关面板，焦点回到打开它的那一行。
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(failedLink).toBeFocused();

	// 键盘：空格打开，再按空格关闭（焦点留在行上）。
	await page.keyboard.press("Space");
	await expect(panelOf(page, failed)).toBeVisible();
	await expect(failedRow).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("Space");
	await expect(panelOf(page, failed)).toBeHidden();
	await expect(failedLink).toBeFocused();

	// 再打开，↓ 移到下一行（换选中、换面板内容）。
	await page.keyboard.press("Space");
	await expect(panelOf(page, failed)).toBeVisible();
	await page.keyboard.press("ArrowDown");
	await expect(panelOf(page, ok)).toBeVisible();
	await expect(okRow).toHaveAttribute("aria-selected", "true");
	await expect(okRow.getByRole("button", { name: ok.slice(0, 8) })).toBeFocused();
	await expect(panelOf(page, ok).getByRole("img", { name: "成功" })).toBeVisible();

	// 关闭按钮关面板，焦点还回那一行。
	await panelOf(page, ok).getByRole("button", { name: "关闭详情" }).click();
	await expect(panelOf(page, ok)).toBeHidden();
	await expect(okRow.getByRole("button", { name: ok.slice(0, 8) })).toBeFocused();
	await expect(table(page).getByRole("columnheader")).toHaveCount(9);
});

test("04-D 面板：复制错误写入剪贴板并提示；成功运行不显示复制错误", async ({
	page,
	context,
	controlPlane,
	connectAgent,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "混合压测", document());
	const ok = await triggerRun(controlPlane, scenario);
	await agent.succeed(await agent.nextAssign());
	await agent.succeed(await agent.nextAssign());
	const failed = await triggerRun(controlPlane, scenario);
	await agent.fail(await agent.nextAssign());

	await page.goto("/runs");
	await rowOf(page, failed).getByRole("cell").nth(1).click();
	const panel = panelOf(page, failed);
	await panel.getByRole("button", { name: "复制错误" }).click();
	await expect(page.locator("[data-sonner-toast]")).toContainText("已复制错误");
	await expect
		.poll(async () => JSON.parse(await page.evaluate(() => navigator.clipboard.readText())))
		.toMatchObject({
			error: "boom",
			node: "check",
			chain: "main",
		});

	await rowOf(page, ok).getByRole("cell").nth(1).click();
	await expect(panelOf(page, ok)).toBeVisible();
	await expect(panelOf(page, ok).getByRole("button", { name: "复制错误" })).toHaveCount(0);
});

test("1920×1080 打开详情面板：左表保留 6 列核心列（含监控入口），场景副行写触发人，切换密度右侧不跳", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await page.setViewportSize({ width: 1920, height: 1080 });
	const agent = await connectAgent({ name: "agent", slots: 4 });
	await publishPackage(controlPlane);
	const scenario = await createScenario(controlPlane, "宽屏诊断", document());
	const failed = await triggerRun(controlPlane, scenario);
	await agent.fail(await agent.nextAssign());

	await page.goto("/runs");
	const row = rowOf(page, failed);
	await row.getByRole("cell").nth(1).click();
	const panel = panelOf(page, failed);
	await expect(panel).toBeVisible();

	// 面板打开时左表是 6 列核心列，全部留在表格可视区内（没有被 520px 面板挤掉操作列）。
	const headers = table(page).getByRole("columnheader");
	await expect(headers).toHaveText(["运行号", "场景", "状态", "耗时", "开始时间", "监控"]);
	const tableBox = await table(page).boundingBox();
	if (!tableBox) throw new Error("表格没有布局盒");
	for (let i = 0; i < 6; i++) {
		const cell = await row.getByRole("cell").nth(i).boundingBox();
		expect(cell, `第 ${i + 1} 列`).not.toBeNull();
		expect((cell?.x ?? 0) + (cell?.width ?? 0), `第 ${i + 1} 列越过表格右缘`).toBeLessThanOrEqual(
			tableBox.x + tableBox.width + 1,
		);
	}
	// 场景单元格的副行是触发人；行尾「监控」进入运行监控页。
	await expect(row.getByRole("cell").nth(1)).toContainText("tester");
	await expect(row.getByRole("link", { name: "监控" })).toBeVisible();

	// 诊断面板：失败摘要、节点统计、节点执行顺序、错误详情与直达监控。
	await expect(panel).toContainText("失败于 check");
	await expect(panel.getByLabel("节点统计")).toContainText("失败");
	await expect(panel.getByTestId("panel-error-detail")).toContainText("boom");
	await expect(panel.getByTestId("panel-node-steps")).toContainText("check");

	// 切「舒适 / 紧凑」：右侧面板与分页的位置和高度不跳（左表最小高度固定为舒适密度）。
	const pagination = page.getByRole("navigation", { name: "分页" });
	const panelBefore = await panel.boundingBox();
	const pagerBefore = await pagination.boundingBox();
	await page.getByRole("button", { name: "紧凑" }).click();
	await expect(page.getByRole("button", { name: "紧凑" })).toHaveAttribute("aria-pressed", "true");
	const panelAfter = await panel.boundingBox();
	const pagerAfter = await pagination.boundingBox();
	expect(Math.abs((panelAfter?.y ?? 0) - (panelBefore?.y ?? 0))).toBeLessThanOrEqual(1);
	expect(Math.abs((panelAfter?.height ?? 0) - (panelBefore?.height ?? 0))).toBeLessThanOrEqual(1);
	expect(Math.abs((pagerAfter?.y ?? 0) - (pagerBefore?.y ?? 0))).toBeLessThanOrEqual(1);

	// 行尾「监控」链接进入运行监控页。
	await row.getByRole("link", { name: "监控" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${failed}(\\?|$)`));
});
