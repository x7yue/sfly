// 控制台左栏的运行块：头部、线路、进行中的节点、三个按钮，以及运行多时的紧凑行与线路的分栏。

import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage, triggerRun } from "./support";
import { lateSubflowRun, longChainRun, mainChain, manyRuns, seedWall } from "./wall-support";

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 一个运行块（区域名称是场景名）。 */
const block = (page: Page, scenario: string) =>
	region(page, "正在运行").getByRole("region", { name: scenario, exact: true });

test("运行块：场景、版本、运行编号、触发人和开始时间，右上角是大号的已运行时长；按开始时间从新到旧", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { running } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const blocks = region(page, "正在运行").getByRole("heading", { level: 3 });
	await expect(blocks).toHaveText(["撮合压测", "夜间巡检"]);

	const run = block(page, "撮合压测");
	await expect(run).toContainText("运行中");
	await expect(run).toContainText("v1");
	await expect(run).toContainText(running.slice(0, 8));
	await expect(run).toContainText("tester 触发 · 开始 01-01 09:05");
	const elapsed = run.getByTestId("run-elapsed");
	await expect(elapsed).toHaveText("15s");
	await expect(run).toContainText("已运行");
	// 全站唯一的大字号：hero 28/34 600。
	expect(await elapsed.evaluate((el) => getComputedStyle(el).fontSize)).toBe("28px");
});

test("线路：每条链一行，节点是站，已完成数写在右边；子流程从触发它的异步任务节点那一列分出", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const lines = block(page, "撮合压测").getByRole("list", { name: "各链进度" });
	const rows = lines.locator(":scope > li");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0).getByRole("listitem")).toHaveText([
		"entry（成功）",
		"spawn（成功）",
		"probe（执行中）",
	]);
	await expect(rows.nth(0)).toContainText("主链");
	await expect(rows.nth(0)).toContainText("2/3");
	await expect(rows.nth(1).getByRole("listitem")).toHaveText(["sub（成功）", "verify（失败）"]);
	await expect(rows.nth(1)).toContainText("子流程 sub");
	await expect(rows.nth(1)).toContainText("1/2");

	// 子流程的第一站和主链上的 spawn 对齐；进入执行中的 probe 的那一段是青色。
	const station = (row: number, name: string) =>
		rows.nth(row).getByRole("listitem").filter({ hasText: name });
	const [spawn, sub] = await Promise.all([
		station(0, "spawn").boundingBox(),
		station(1, "sub").boundingBox(),
	]);
	expect(Math.abs((spawn?.x ?? 0) - (sub?.x ?? Number.NaN))).toBeLessThan(1);
	const segment = (name: string) =>
		station(0, name).evaluate((li) => {
			const line = li.querySelector("[aria-hidden]:not([data-status-dot])");
			return line ? getComputedStyle(line).backgroundColor : "";
		});
	const signal = await page.evaluate(() => {
		const probe = document.createElement("i");
		probe.style.color = "var(--running)";
		document.body.append(probe);
		const color = getComputedStyle(probe).color;
		probe.remove();
		return color;
	});
	expect(await segment("spawn")).toBe(signal);
	expect(await segment("entry")).not.toBe(signal);
});

test("线路：链名列宽只按展开的运行块算：收起成一行的运行有很长的子流程名，不让展开的块多出空白", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 12 });
	await publishPackage(controlPlane);
	// 6 个以上运行：都是收起成一行的紧凑行。其中一个的子流程名字很长（收起时看不到它的线路）。
	await manyRuns(controlPlane, agent, clock, 5);
	const longName = "一个名字特别特别长的子流程用来撑宽链名那一列";
	const base = mainChain(agent.name, ["prepare", "soak"]);
	const scenario = await createScenario(controlPlane, "浸泡 长名", {
		...base,
		nodes: [
			...base.nodes.slice(0, 2),
			{ id: "spawn", kind: "async", params: {} },
			...base.nodes.slice(2),
			{ id: "sub", kind: "subflow_entry", name: longName },
			{ id: "s1", kind: "package", package: "demo-checks", node: "ping", inputs: { host: "s1" } },
		],
		edges: [
			{ from: "entry", to: "prepare", kind: "chain" },
			{ from: "prepare", to: "spawn", kind: "chain" },
			{ from: "spawn", to: "soak", kind: "chain" },
			{ from: "sub", to: "s1", kind: "chain" },
			{ from: "spawn", to: "sub", kind: "dispatch" },
		],
	});
	await triggerRun(controlPlane, scenario);
	for (let i = 0; i < 3; i++) {
		const task = await agent.nextAssign();
		if (task.nodeId === "prepare") await agent.succeed(task);
	}
	await page.goto("/p/default");
	const left = region(page, "正在运行");
	await expect(left.getByRole("button", { expanded: false })).toHaveCount(6);

	// 展开一个只有主链的运行块：它的链名列只按它自己（「主链」）算，不被收起的那个运行的长名字撑宽。
	await left.getByRole("button", { expanded: false }).last().click();
	const lines = left.getByRole("region").getByRole("list", { name: "各链进度" });
	await expect(lines).toHaveCount(1);
	const labelColumn = await lines.evaluate((el) => {
		const first = el.querySelector("li > span:first-child");
		return first ? first.getBoundingClientRect().width : Number.NaN;
	});
	expect(labelColumn).toBeLessThan(80);
});

test("线路：上下排着的运行块里，线路从同一个横坐标开始（链名那一列同宽），链名都完整", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	// 「撮合压测」有子流程（链名「子流程 sub」），「夜间巡检」只有主链：各块自己取链名的宽度时，线路的起点会错开。
	const lines = (scenario: string) => block(page, scenario).getByRole("list", { name: "各链进度" });
	const firstStation = (scenario: string) =>
		lines(scenario).locator(":scope > li").first().getByRole("listitem").first();
	await expect(lines("撮合压测").locator(":scope > li")).toHaveCount(2);
	await expect(lines("夜间巡检").locator(":scope > li")).toHaveCount(1);
	const [stress, nightly] = await Promise.all([
		firstStation("撮合压测").boundingBox(),
		firstStation("夜间巡检").boundingBox(),
	]);
	expect(stress?.x).toBeGreaterThan(0);
	expect(Math.abs((stress?.x ?? 0) - (nightly?.x ?? Number.NaN))).toBeLessThan(1);

	// 链名都完整（列宽按最长的链名估的，不够时末尾才省略）。
	for (const scenario of ["撮合压测", "夜间巡检"]) {
		for (const label of await lines(scenario).locator("> li > span:first-child").all()) {
			const clipped = await label.evaluate((el) =>
				[...el.querySelectorAll("[data-truncate-clip]")].some((c) => c.scrollWidth > c.clientWidth),
			);
			expect(clipped).toBe(false);
		}
	}
});

test("进行中的节点那一行：节点、Agent、尝试号、已执行时长；排队中的节点写状态；运行监控概览的链路里写法一样", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { queued } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	await expect(
		block(page, "撮合压测").getByRole("list", { name: "进行中的节点" }).getByRole("listitem"),
	).toHaveText(["probeagent-linux · 第 1 次尝试 · 15s"]);
	await expect(
		block(page, "夜间巡检").getByRole("list", { name: "进行中的节点" }).getByRole("listitem"),
	).toHaveText([
		// 排队中的节点写明在等什么（#601，和概览同一句话）。
		"ping第 1 次尝试 · 排队中 · 等 agent-mac（不在线，已离线 1h 05m）· 排队 20s · 9m 40s 后超时",
	]);

	// 点进概览，停在排队上的运行仍写排队中的节点，不会整行消失；概览里还写明在等谁、等了多久（#457）。
	await page.goto(`/runs/${queued}?view=overview`);
	await expect(page.getByRole("list", { name: "进行中的节点" }).getByRole("listitem")).toHaveText([
		"ping 第 1 次尝试 · 排队中 · 等 agent-mac（不在线，已离线 1h 05m）· 排队 20s · 9m 40s 后超时",
	]);
});

test("运行块的三个按钮：打开运行监控、在画布中打开、取消运行（走现有的确认流程）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { running, stress } = await seedWall({ page, controlPlane, connectAgent, clock });
	await page.goto("/p/default");
	const run = block(page, "撮合压测");
	await expect(run.getByRole("link", { name: "打开运行监控" })).toHaveAttribute(
		"href",
		`/p/default/runs/${running}`,
	);
	await expect(run.getByRole("link", { name: "在画布中打开" })).toHaveAttribute(
		"href",
		`/p/default/orchestrations/${stress}?run=${running}`,
	);
	await run.getByRole("button", { name: "取消运行" }).click();
	await expect(page.getByRole("dialog", { name: /取消运行/ })).toBeVisible();
	await page.keyboard.press("Escape");

	await run.getByRole("link", { name: "打开运行监控" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${running}(\\?|$)`));
});

test("运行多时：3 个以上运行时每块的进行中节点只列前 2 个，其余写「还有 N 个」", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 8 });
	await publishPackage(controlPlane);
	const parallel = await createScenario(controlPlane, "并行", {
		...mainChain("agent-a", ["a"]),
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: "s1", kind: "async", params: {} },
			{ id: "s2", kind: "async", params: {} },
			{ id: "a", kind: "package", package: "demo-checks", node: "ping", inputs: { host: "a" } },
			{ id: "sa", kind: "subflow_entry", name: "甲" },
			{ id: "b", kind: "package", package: "demo-checks", node: "ping", inputs: { host: "b" } },
			{ id: "sb", kind: "subflow_entry", name: "乙" },
			{ id: "c", kind: "package", package: "demo-checks", node: "ping", inputs: { host: "c" } },
		],
		edges: [
			{ from: "entry", to: "s1", kind: "chain" },
			{ from: "s1", to: "s2", kind: "chain" },
			{ from: "s2", to: "a", kind: "chain" },
			{ from: "sa", to: "b", kind: "chain" },
			{ from: "sb", to: "c", kind: "chain" },
			{ from: "s1", to: "sa", kind: "dispatch" },
			{ from: "s2", to: "sb", kind: "dispatch" },
		],
	});
	await triggerRun(controlPlane, parallel);
	for (let i = 0; i < 3; i++) await agent.nextAssign();
	await manyRuns(controlPlane, agent, clock, 2);
	await page.goto("/p/default");
	const nodes = block(page, "并行")
		.getByRole("list", { name: "进行中的节点" })
		.getByRole("listitem");
	await expect(nodes).toHaveCount(3);
	await expect(nodes.last()).toHaveText("还有 1 个");
});

test("运行多时：6 个以上运行时运行块换成一行一个的紧凑行，点开展开成运行块，收起后焦点回到这一行", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 8 });
	await publishPackage(controlPlane);
	const runs = await manyRuns(controlPlane, agent, clock, 6);
	const focusRequests: string[] = [];
	page.on("request", (r) => {
		if (new URL(r.url()).pathname.endsWith("/focus")) focusRequests.push(r.url());
	});
	await page.goto("/p/default");
	const left = region(page, "正在运行");
	const rows = left.getByRole("button", { expanded: false });
	await expect(rows).toHaveCount(6);
	await expect(left.getByRole("region")).toHaveCount(0);
	await expect(rows.first()).toContainText("浸泡 06");
	await expect(rows.first()).toContainText("soak");
	await expect(rows.first().getByRole("img", { name: "主链 2/4" })).toBeVisible();
	// 紧凑行不取读数：等到控制台接口又轮询了一次，仍然没有读数请求。
	await page.waitForRequest((r) => new URL(r.url()).pathname === "/api/projects/default/dashboard");
	expect(focusRequests).toEqual([]);

	await rows.first().click();
	const expanded = block(page, "浸泡 06");
	await expect(expanded).toBeVisible();
	const collapse = expanded.getByRole("button", { name: "收起" });
	await expect(collapse).toBeFocused();
	await expect(left.getByRole("button", { expanded: false })).toHaveCount(5);
	await expect.poll(() => focusRequests.length).toBeGreaterThan(0);
	expect(focusRequests.every((url) => url.includes(`/runs/${runs[5]}/focus`))).toBe(true);

	await collapse.click();
	await expect(block(page, "浸泡 06")).toHaveCount(0);
	await expect(left.getByRole("button", { expanded: false }).first()).toBeFocused();
});

test("线路：站名分余量时不挤掉每条链的名称（30 个节点的长链和它的子流程）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 4 });
	await publishPackage(controlPlane);
	await longChainRun(controlPlane, agent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto("/p/default");
	const lines = page.getByRole("list", { name: "各链进度" });
	await expect(lines).toContainText("已完成 15 个");

	// 每条链的名称整个看得见：「主链」「子流程 监控」（第一列取链名的全宽，站名那几列分余量时不和它抢）。
	const labels = lines.locator("> li > span:first-child");
	await expect(labels).toHaveCount(2);
	for (const label of await labels.all()) {
		const clipped = await label.evaluate((el) =>
			[...el.querySelectorAll("[data-truncate-clip]")].some((c) => c.scrollWidth > c.clientWidth),
		);
		expect(clipped).toBe(false);
	}
	await expect(labels.nth(1)).toContainText("子流程 监控");
});

test("线路：子流程从靠后的列分出、列很多时，线路不伸出运行块，每条链右边的计数都在运行块里", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({ name: "agent-a", slots: 4 });
	await publishPackage(controlPlane);
	await lateSubflowRun(controlPlane, agent);
	await page.clock.setFixedTime(clock.now());
	// 最窄的窗口：运行块最窄，11 列站名挤不下。
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/p/default");
	const lines = page.getByRole("list", { name: "各链进度" });
	await expect(lines.locator("> li")).toHaveCount(2);

	// 线路自己没有溢出（站名那几列可以缩到 0，截断站名），每条链的计数落在运行块里面。
	expect(await lines.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	const counts = lines.locator("> li > span:last-child");
	await expect(counts).toHaveText(["5/7", "1/7"]);
	for (const count of await counts.all()) {
		await expect(count).toBeInViewport({ ratio: 1 });
		const inside = await count.evaluate((el) => {
			const block = el.closest("section");
			if (!block) throw new Error("计数不在运行块里");
			return el.getBoundingClientRect().right <= block.getBoundingClientRect().right + 0.5;
		});
		expect(inside).toBe(true);
	}
});
