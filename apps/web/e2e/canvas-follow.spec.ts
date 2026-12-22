import type { Locator, Page } from "@playwright/test";
import type { AssignedTask, FakeAgent } from "../../server/test/support/fake-agent.js";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { dock, edge, inspector, nodeCard } from "./editor-support";
import { type E2eFixtures, expect, test } from "./fixtures";
import { createScenario, publishPackage, triggerRun } from "./support";

// 编排画布运行状态的「跟随执行」（F）和连线的流动：连线只在刚变成执行中时流动两遍，跟随执行只移动镜头。

const ping = (id: string, x: number, y: number) => ({
	id,
	kind: "package",
	package: "demo-checks",
	node: "ping",
	inputs: { host: id },
	position: { x, y },
});

/**
 * 主链 entry → n1 → n2 → spawn → n3，spawn 触发的子流程「监控」mon → watch 在下面一行。
 * n1 和 n2 隔得很远：n2 开始执行时 n1 已经在视野外，镜头必须移动才能框住它。
 */
const FOLLOW_SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [], position: { x: 0, y: 0 } },
		ping("n1", 252, 0),
		ping("n2", 1500, 0),
		{ id: "spawn", kind: "async", params: {}, position: { x: 1752, y: 0 } },
		ping("n3", 2004, 0),
		{ id: "mon", kind: "subflow_entry", name: "监控", params: [], position: { x: 1656, y: 230 } },
		ping("watch", 1908, 230),
	],
	edges: [
		{ from: "entry", to: "n1", kind: "chain" },
		{ from: "n1", to: "n2", kind: "chain" },
		{ from: "n2", to: "spawn", kind: "chain" },
		{ from: "spawn", to: "n3", kind: "chain" },
		{ from: "spawn", to: "mon", kind: "dispatch" },
		{ from: "mon", to: "watch", kind: "chain" },
	],
	packages: { "demo-checks": "1.2.0" },
};

/** 触发运行：n1 执行中，之后由测试逐个推进。 */
async function startRun(controlPlane: TestControlPlane, connectAgent: E2eFixtures["connectAgent"]) {
	const agent = await connectAgent({
		name: "agent-a",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane);
	const scenarioId = await createScenario(controlPlane, "跟随执行", FOLLOW_SCENARIO);
	const runId = await triggerRun(controlPlane, scenarioId);
	const n1 = await agent.nextAssign();
	return { agent, scenarioId, runId, n1 };
}

/** 收下 n 个新派发的任务，按节点 ID 索引。 */
async function assigns(agent: FakeAgent, n: number) {
	const tasks: Record<string, AssignedTask> = {};
	for (let i = 0; i < n; i++) {
		const task = await agent.nextAssign();
		tasks[task.nodeId] = task;
	}
	return tasks;
}

/** 从 n2 执行中推进到运行结束：n2 之后 n3 与子流程里的 watch 同时执行，全部成功。 */
async function finishRun(agent: FakeAgent, n2: AssignedTask) {
	await agent.succeed(n2);
	const rest = await assigns(agent, 2);
	await agent.succeed(rest.n3 as AssignedTask);
	await agent.succeed(rest.watch as AssignedTask);
}

const openRun = async (page: Page, scenarioId: string, runId: string) => {
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(followButton(page)).toBeVisible();
};

const followButton = (page: Page) => dock(page).getByRole("button", { name: "跟随执行" });

/** 浏览器里记住的跟随执行的选择：1 打开，0 关闭，没选过时没有。 */
const storedFollow = (page: Page) =>
	page.evaluate(() => localStorage.getItem("sfly.canvas.follow"));

/**
 * 这些元素是不是都框在可见区域里（画布凹槽左边、检查器左边、工具条上面），
 * 整体水平居中在凹槽左边缘到检查器左边缘的那一块：左右两侧的边距相同，所以中心在两边的中点。
 */
async function framed(page: Page, targets: Locator[]) {
	const [region, panel, toolbar, ...boxes] = await Promise.all([
		page.locator("[data-canvas-region]").boundingBox(),
		inspector(page).boundingBox(),
		dock(page).boundingBox(),
		...targets.map((t) => t.boundingBox()),
	]);
	if (!region || !panel || !toolbar || boxes.some((b) => b === null)) return false;
	const shown = boxes as NonNullable<(typeof boxes)[number]>[];
	const left = Math.min(...shown.map((b) => b.x));
	const right = Math.max(...shown.map((b) => b.x + b.width));
	const top = Math.min(...shown.map((b) => b.y));
	const bottom = Math.max(...shown.map((b) => b.y + b.height));
	const inside = left >= region.x && right <= panel.x && top >= region.y && bottom <= toolbar.y;
	return inside && Math.abs((left + right) / 2 - (region.x + panel.x) / 2) <= 2;
}

const region = (page: Page) => page.getByRole("region", { name: "子流程 监控" });

/** 拖动画布的空白处。 */
async function dragCanvas(page: Page) {
	await page.mouse.move(300, 700);
	await page.mouse.down();
	await page.mouse.move(380, 720, { steps: 6 });
	await page.mouse.up();
}

/**
 * 等镜头开始平移（视口的 transform 第一次变化），在同一刻往这个节点上派发一次真实的鼠标按下、抬起和点击。
 * 不用 sleep 卡 200ms：变化的那一刻过渡已经跑起来（第一帧 transform 已经写上去了），
 * d3-zoom 的 mousedown 会打断它——这就是 #382 里「平移途中点节点」的那一下。
 * 装着观察器期间还可能有一次同值的 style 重写（React 重新渲染），按 transform 有没有变来筛掉。
 */
async function clickWhileFraming(page: Page, id: string) {
	await page.evaluate((nodeId) => {
		const viewport = document.querySelector(".react-flow__viewport");
		const node = document.querySelector(`[data-node-id="${nodeId}"]`);
		if (!viewport || !node) throw new Error("画布还没渲染好");
		const start = viewport.getAttribute("style");
		const log = { fired: false };
		(window as Window & { followInterrupt?: typeof log }).followInterrupt = log;
		const observer = new MutationObserver(() => {
			if (log.fired || viewport.getAttribute("style") === start) return;
			log.fired = true;
			observer.disconnect();
			// 带 view：d3-zoom 的 mousedown 处理器会 d3Drag.dragDisable(event.view)，没有 view 时它拿到空选择。
			for (const type of ["mousedown", "mouseup", "click"]) {
				node.dispatchEvent(
					new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 }),
				);
			}
		});
		observer.observe(viewport, { attributes: true, attributeFilter: ["style"] });
	}, id);
}

/** 平移途中那次点击有没有真的发生（观察器看到 transform 变了）。 */
const clickedWhileFraming = (page: Page) =>
	page.evaluate(
		() => (window as Window & { followInterrupt?: { fired: boolean } }).followInterrupt?.fired,
	);

/**
 * 等镜头开始平移（视口的 transform 第一次变化），在同一刻按下鼠标把画布拖走。
 * mousedown 打在画布上、mousemove/mouseup 打在 window 上，就是 d3-zoom 的拖动；
 * 拖动的第一下 onMove 就该关掉跟随、注销待收尾的那次平移，拖完不能被拽回执行中的节点。
 * 抬起时的 transform 记下来，之后看镜头有没有再动。
 */
async function dragWhileFraming(page: Page) {
	await page.evaluate(() => {
		const viewport = document.querySelector(".react-flow__viewport");
		const pane = document.querySelector(".react-flow__pane");
		if (!viewport || !pane) throw new Error("画布还没渲染好");
		const start = viewport.getAttribute("style");
		const log: { fired: boolean; style: string | null } = { fired: false, style: null };
		(window as Window & { followDrag?: typeof log }).followDrag = log;
		const observer = new MutationObserver(() => {
			if (log.fired || viewport.getAttribute("style") === start) return;
			log.fired = true;
			observer.disconnect();
			const box = pane.getBoundingClientRect();
			const from = { x: box.left + 240, y: box.top + 200 };
			// 带 view：d3-zoom 的 mousedown 处理器会 d3Drag.dragDisable(event.view)。
			const mouse = (type: string, x: number, y: number) =>
				new MouseEvent(type, {
					bubbles: true,
					cancelable: true,
					view: window,
					button: 0,
					buttons: 1,
					clientX: x,
					clientY: y,
				});
			pane.dispatchEvent(mouse("mousedown", from.x, from.y));
			for (let step = 1; step <= 6; step++) {
				window.dispatchEvent(mouse("mousemove", from.x - step * 20, from.y - step * 10));
			}
			window.dispatchEvent(mouse("mouseup", from.x - 120, from.y - 60));
			log.style = viewport.getAttribute("style");
		});
		observer.observe(viewport, { attributes: true, attributeFilter: ["style"] });
	});
}

/** 平移途中那次拖动有没有真的发生。 */
const draggedWhileFraming = (page: Page) =>
	page.evaluate(() => (window as Window & { followDrag?: { fired: boolean } }).followDrag?.fired);

/** 拖动抬起时的视口 transform。 */
const draggedTo = (page: Page) =>
	page.evaluate(
		() => (window as Window & { followDrag?: { style: string | null } }).followDrag?.style ?? null,
	);

/**
 * 等视口停下来：连续 `quiet` 毫秒没有 transform 变化就算停了，返回停下时的 transform。
 * 拖动之后用它看镜头有没有被 200ms 的补框拽回去；拽回去的话，这里拿到的是补框的目标。
 */
async function viewportSettled(page: Page, quiet = 250) {
	return page.evaluate(
		(q) =>
			new Promise<string>((resolve, reject) => {
				const viewport = document.querySelector(".react-flow__viewport");
				if (!viewport) return reject(new Error("画布还没渲染好"));
				const observer = new MutationObserver(() => {
					clearTimeout(timer);
					timer = setTimeout(stop, q);
				});
				const deadline = setTimeout(() => {
					observer.disconnect();
					reject(new Error("视口一直没停"));
				}, 5_000);
				let timer = setTimeout(stop, q);
				function stop() {
					clearTimeout(deadline);
					observer.disconnect();
					resolve(viewport?.getAttribute("style") ?? "");
				}
				observer.observe(viewport, { attributes: true, attributeFilter: ["style"] });
			}),
		quiet,
	);
}

test("跟随执行：打开时镜头框住执行中的节点；执行前沿变化后镜头平移到新的节点，选中的节点不变", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect(nodeCard(page, "n1")).toHaveAttribute("data-run", "running");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);

	await nodeCard(page, "n1").click();
	await expect(nodeCard(page, "n1")).toHaveAttribute("aria-pressed", "true");

	await agent.succeed(n1);
	const afterN1 = await assigns(agent, 1);
	await expect(nodeCard(page, "n2")).toHaveAttribute("data-run", "running");
	await expect.poll(() => framed(page, [nodeCard(page, "n2")]), { timeout: 10_000 }).toBe(true);
	// 只移动了镜头：选中的还是 n1，检查器显示的也是它。
	await expect(nodeCard(page, "n1")).toHaveAttribute("aria-pressed", "true");
	await expect(nodeCard(page, "n2")).toHaveAttribute("aria-pressed", "false");
	await expect(inspector(page).getByTestId("run-summary")).toBeVisible();
	await expect(inspector(page)).toContainText("n1");

	// n2 结束后主链上的 n3 与子流程里的 watch 一起执行：n3 连同子流程区域都框在视野里。
	await agent.succeed(afterN1.n2 as AssignedTask);
	await assigns(agent, 2);
	await expect(nodeCard(page, "n3")).toHaveAttribute("data-run", "running");
	await expect(nodeCard(page, "watch")).toHaveAttribute("data-run", "running");
	await expect
		.poll(() => framed(page, [nodeCard(page, "n3"), region(page)]), { timeout: 10_000 })
		.toBe(true);
	await expect(nodeCard(page, "n1")).toHaveAttribute("aria-pressed", "true");
});

test("拖动画布就停止跟随并播报，按 F 恢复；键盘选到视野外的节点时镜头跟过去并暂停跟随；运行结束后按钮关闭", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);
	const announcements = page.getByRole("status").filter({ hasText: "跟随执行" });

	// 拖动画布：停止跟随，读屏收到播报。
	await dragCanvas(page);
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	await expect(announcements).toHaveText("已停止跟随执行，按 F 恢复");

	// 之后执行推进到 n2，F 恢复：镜头框住 n2。
	await agent.succeed(n1);
	const afterN1 = await assigns(agent, 1);
	await expect(nodeCard(page, "n2")).toHaveAttribute("data-run", "running");
	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n2")]), { timeout: 10_000 }).toBe(true);

	// 键盘：方向键选中入口，它在视野外，镜头平移过去并暂停跟随；选中的节点是入口，F 恢复后选中不变。
	await page.locator("[data-canvas-region]").focus();
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "entry")).toHaveAttribute("aria-pressed", "true");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	await expect(announcements).toHaveText("镜头已移到选中的节点，已停止跟随执行，按 F 恢复");
	await expect.poll(() => framed(page, [nodeCard(page, "entry")])).toBe(true);
	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n2")]), { timeout: 10_000 }).toBe(true);
	await expect(nodeCard(page, "entry")).toHaveAttribute("aria-pressed", "true");

	// 运行结束：跟随自动关闭，按钮不能再按下，F 也不再生效。「仍是 aria-pressed=false」证明不了 F 没生效（结束后本来就是
	// false），所以先用按钮把选择关掉（记在浏览器里：0），结束后按 F：生效的话会把选择改成 1。
	await followButton(page).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBe("0");
	await finishRun(agent, afterN1.n2 as AssignedTask);
	await expect(followButton(page)).toBeDisabled();
	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBe("0");
});

test("点工具条的缩放按钮也停止跟随并播报，按 F 恢复", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { scenarioId, runId } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);

	await dock(page).getByRole("button", { name: "放大" }).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	await expect(page.getByRole("status").filter({ hasText: "跟随执行" })).toHaveText(
		"已停止跟随执行，按 F 恢复",
	);
	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);
});

test("拖动画布、缩放、键盘选到视野外只在当前页面停止跟随：不写进浏览器，刷新后仍跟随；按钮和 F 的切换才记住", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	// n2 在远处执行：入口在视野外，键盘选到它时镜头要平移过去。
	await agent.succeed(n1);
	await assigns(agent, 1);
	await openRun(page, scenarioId, runId);
	await expect.poll(() => framed(page, [nodeCard(page, "n2")])).toBe(true);
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");

	// 拖动画布。
	await dragCanvas(page);
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBeNull();
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n2")])).toBe(true);

	// 工具条的缩放按钮。
	await dock(page).getByRole("button", { name: "放大" }).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBeNull();
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => framed(page, [nodeCard(page, "n2")])).toBe(true);

	// 键盘选到视野外的节点：入口在视野外，镜头平移过去并暂停跟随。
	await page.locator("[data-canvas-region]").focus();
	await page.keyboard.press("ArrowRight");
	await expect(nodeCard(page, "entry")).toHaveAttribute("aria-pressed", "true");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBeNull();
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");

	// 停止之后按 F 恢复；按钮和 F 是用户的切换，这时才写进浏览器：F 记成打开，按钮关掉记成关闭，刷新后仍然关着。
	await dock(page).getByRole("button", { name: "放大" }).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	expect(await storedFollow(page)).toBe("1");
	await followButton(page).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	expect(await storedFollow(page)).toBe("0");
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
});

test("跟随执行第一次默认打开，之后记住这个浏览器里上次的选择，刷新后保持；运行结束自动关闭不改这个选择", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");

	await followButton(page).click();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");

	await page.keyboard.press("f");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	await page.reload();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");

	// 运行结束后自动关闭，再触发一次运行，打开时仍然跟随。
	await agent.succeed(n1);
	await finishRun(agent, (await assigns(agent, 1)).n2 as AssignedTask);
	await expect(followButton(page)).toBeDisabled();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	const next = await triggerRun(controlPlane, scenarioId);
	await agent.nextAssign();
	await openRun(page, scenarioId, next);
	await expect(followButton(page)).toBeEnabled();
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
});

test("连线：已经在执行的连线是静止的实线，刚变成执行中的那一段青色虚线流动两遍后变回实线", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await page.addInitScript(() => {
		const events: { type: string; name: string; edge: string }[] = [];
		(window as unknown as { edgeAnimations: typeof events }).edgeAnimations = events;
		for (const type of ["animationstart", "animationiteration", "animationend"]) {
			document.addEventListener(
				type,
				(event) => {
					const target = event.target as Element | null;
					const edge = target?.getAttribute?.("data-edge");
					if (edge) events.push({ type, name: (event as AnimationEvent).animationName, edge });
				},
				true,
			);
		}
	});
	const recorded = (id: string) =>
		page.evaluate(
			(wanted) =>
				(
					window as unknown as { edgeAnimations: { type: string; name: string; edge: string }[] }
				).edgeAnimations
					.filter((e) => e.edge === wanted && e.name === "edge-enter")
					.map((e) => e.type),
			id,
		);

	await openRun(page, scenarioId, runId);
	await expect(edge(page, "chain:entry->n1")).toHaveAttribute("data-run", "live");
	await expect(edge(page, "chain:entry->n1")).toHaveCSS("animation-name", "none");
	await expect(edge(page, "chain:entry->n1")).toHaveCSS("stroke-dasharray", "none");

	await agent.succeed(n1);
	await assigns(agent, 1);
	await expect(edge(page, "chain:n1->n2")).toHaveAttribute("data-run", "live");
	await expect(edge(page, "chain:n1->n2")).toHaveCSS("animation-name", "edge-enter");
	await expect(edge(page, "chain:n1->n2")).toHaveCSS("animation-iteration-count", "2");
	await expect
		.poll(() => recorded("chain:n1->n2"), { timeout: 10_000 })
		.toEqual(["animationstart", "animationiteration", "animationend"]);
	await expect(edge(page, "chain:n1->n2")).toHaveCSS("stroke-dasharray", "none");
	// 页面打开时就在执行的那一段，从头到尾没有流动过。
	expect(await recorded("chain:entry->n1")).toEqual([]);
});

test("减少动效时连线不流动", async ({ page, controlPlane, connectAgent }) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await openRun(page, scenarioId, runId);
	await expect(edge(page, "chain:entry->n1")).toHaveAttribute("data-run", "live");

	await agent.succeed(n1);
	await assigns(agent, 1);
	await expect(edge(page, "chain:n1->n2")).toHaveAttribute("data-run", "live");
	await expect(edge(page, "chain:n1->n2")).toHaveCSS("animation-name", "none");
	await expect(edge(page, "chain:n1->n2")).toHaveCSS("stroke-dasharray", "none");
	expect(await edge(page, "chain:n1->n2").evaluate((el) => el.getAnimations().length)).toBe(0);
});

test("跟随执行：镜头平移途中点了节点，被打断的平移重新框住执行中的节点，跟随不停", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);

	// n2 开始执行，停留 2 秒后镜头平移过去；平移的第一帧就在 n1 上点一下。
	await clickWhileFraming(page, "n1");
	await agent.succeed(n1);
	await assigns(agent, 1);
	await expect(nodeCard(page, "n2")).toHaveAttribute("data-run", "running");
	await expect.poll(() => clickedWhileFraming(page), { timeout: 10_000 }).toBe(true);

	// 那一下真的点到了 n1 上（选了它），跟随没有停。
	await expect(nodeCard(page, "n1")).toHaveAttribute("aria-pressed", "true");
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "true");
	// 跟随开着就必须框住执行中的节点：停在半路还亮着「跟随」就是 #382（红的时候失败信息会这么写）。
	await expect
		.poll(
			async () => {
				if (await framed(page, [nodeCard(page, "n2")])) return "框住执行中的 n2";
				const lit = (await followButton(page).getAttribute("aria-pressed")) === "true";
				return lit ? "停在半路，跟随按钮仍亮（#382）" : "停在半路，跟随已关";
			},
			{ timeout: 10_000 },
		)
		.toBe("框住执行中的 n2");
});

test("跟随执行：平移途中拖动画布，镜头停在用户拖到的位置，不被拽回执行中的节点", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const { agent, scenarioId, runId, n1 } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await expect.poll(() => framed(page, [nodeCard(page, "n1")])).toBe(true);

	// n2 开始执行，镜头平移过去；第一帧就把画布拖走。拖动会先关掉跟随、注销待收尾的那次平移。
	await dragWhileFraming(page);
	await agent.succeed(n1);
	await assigns(agent, 1);
	await expect(nodeCard(page, "n2")).toHaveAttribute("data-run", "running");
	await expect.poll(() => draggedWhileFraming(page), { timeout: 10_000 }).toBe(true);

	// 拖动关掉了跟随（既有行为）。
	await expect(followButton(page)).toHaveAttribute("aria-pressed", "false");
	// 拖完镜头停在抬起的位置：跟随的重框没有在拖动结束之后把它拽回 n2。
	const at = await draggedTo(page);
	expect(at).not.toBeNull();
	expect(await viewportSettled(page)).toBe(at);
});

test("快捷键面板列出编排画布的「跟随执行」F", async ({ page, controlPlane, connectAgent }) => {
	const { scenarioId, runId } = await startRun(controlPlane, connectAgent);
	await openRun(page, scenarioId, runId);
	await page.keyboard.press("?");
	const panel = page.getByRole("dialog", { name: "快捷键" });
	await expect(panel).toBeVisible();
	const row = panel
		.getByRole("region", { name: "编排画布" })
		.locator("dl > div")
		.filter({ has: page.getByRole("term").filter({ hasText: /^跟随执行$/ }) });
	await expect(row).toHaveText("跟随执行F");
});
