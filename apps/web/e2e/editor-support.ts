import { expect, type Locator, type Page } from "@playwright/test";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { createScenario, publishPackage } from "./support";

/**
 * 编排画布测试用的场景：主链 entry → fetch(http_check) → dispatch(异步任务) → ping，
 * dispatch 调度子流程 sub_entry → sub_ping。入口参数 biz_date（必填）、api_token（secret，没有默认值：默认值只能引用项目密钥，用到的用例自己先设密钥）。
 */
export const editorDocument = {
	default_agent: "agent-linux",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			params: [
				{ name: "biz_date", type: "string", required: true },
				{ name: "api_token", type: "string", secret: true },
			],
		},
		{
			id: "fetch",
			kind: "package",
			package: "demo-checks",
			node: "http_check",
			position: { x: 300, y: 0 },
			inputs: { url: "https://example.test/snap" },
		},
		{
			id: "dispatch",
			kind: "async",
			position: { x: 600, y: 0 },
			params: { date: "${{ params.biz_date }}" },
		},
		{
			id: "ping",
			kind: "package",
			package: "demo-checks",
			node: "ping",
			position: { x: 900, y: 0 },
			inputs: { host: "${{ nodes.fetch.outputs.status }}" },
		},
		{
			id: "sub_entry",
			kind: "subflow_entry",
			name: "sub_entry",
			// 在 dispatch 的调度端口（底边中点）右边：调度连线往右下走，不折回来压住子流程的标题。
			position: { x: 780, y: 180 },
			params: [{ name: "date", type: "string", required: true }],
		},
		{
			id: "sub_ping",
			kind: "package",
			package: "demo-checks",
			node: "ping",
			position: { x: 1080, y: 180 },
			inputs: { host: "${{ params.date }}" },
		},
	],
	edges: [
		{ from: "entry", to: "fetch", kind: "chain" },
		{ from: "fetch", to: "dispatch", kind: "chain" },
		{ from: "dispatch", to: "ping", kind: "chain" },
		{ from: "dispatch", to: "sub_entry", kind: "dispatch" },
		{ from: "sub_entry", to: "sub_ping", kind: "chain" },
	],
	packages: { "demo-checks": "1.2.0" },
};

/** 发布 demo-checks@1.2.0，新建「日终数据处理」并保存为第 1 版；返回场景 ID。 */
export async function createEditorScenario(cp: TestControlPlane): Promise<string> {
	await publishPackage(cp);
	return createScenario(cp, "日终数据处理", editorDocument);
}

/** demo-checks 的节点类型：probe 有一个输出，typed 的输入覆盖整数、数字、布尔、枚举、JSON。 */
export const typedNodes = [
	{
		name: "probe",
		title: "探测",
		entry: "demo_checks.http:probe",
		inputs: { type: "object", properties: {} },
		outputs: { type: "object", properties: { status: { type: "integer" } } },
	},
	{
		name: "typed",
		title: "各种类型",
		entry: "demo_checks.http:typed",
		inputs: {
			type: "object",
			properties: {
				count: { type: "integer" },
				ratio: { type: "number" },
				strict: { type: "boolean" },
				level: { enum: ["low", "high"] },
				options: { type: "object" },
				payload: { type: "array" },
			},
		},
		outputs: { type: "object", properties: {} },
	},
];

/** 主链 entry → probe → typed：typed.count 是整值引用（旧场景的写法），其余是常量。配合 typedNodes 发布的包使用。 */
export const typedDocument = {
	default_agent: "agent-linux",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			params: [
				{ name: "n", type: "number" },
				{ name: "flag", type: "boolean" },
			],
		},
		{
			id: "probe",
			kind: "package",
			package: "demo-checks",
			node: "probe",
			position: { x: 300, y: 0 },
			inputs: {},
		},
		{
			id: "typed",
			kind: "package",
			package: "demo-checks",
			node: "typed",
			position: { x: 600, y: 0 },
			inputs: {
				count: "${{ nodes.probe.outputs.status }}",
				ratio: 0.5,
				strict: true,
				level: "low",
				options: { retries: 2 },
			},
		},
	],
	edges: [
		{ from: "entry", to: "probe", kind: "chain" },
		{ from: "probe", to: "typed", kind: "chain" },
	],
	packages: { "demo-checks": "1.2.0" },
};

/** 画布上的节点卡片（按节点 ID）。 */
export const nodeCard = (page: Page, id: string) => page.locator(`[data-node-id="${id}"]`);

/**
 * 关掉运行状态的「跟随执行」（浏览器里记住的选择设成关闭），在打开页面之前调用：打开画布时是适配视图，执行中节点以外的
 * 节点也在画面里。跟随执行时镜头按 100% 框住执行中的节点，左边已完成的节点在画面外点不到；测的不是跟随执行的用例先关掉它。
 */
export const withoutFollow = (page: Page) =>
	page.addInitScript(() => window.localStorage.setItem("sfly.canvas.follow", "0"));

/** 画布底部的工具条。 */
export const dock = (page: Page) => page.getByRole("toolbar", { name: "画布工具" });
/** 添加节点菜单。 */
export const addMenu = (page: Page) => page.getByRole("dialog", { name: "添加节点" });
/**
 * 点选节点后按 /，打开添加节点菜单：新节点接在这个节点后面，它不是链尾时插在它和下一个节点之间（#816）。返回菜单。
 */
export async function addAfter(page: Page, id: string) {
	await nodeCard(page, id).click();
	await expect(nodeCard(page, id)).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("/");
	await expect(addMenu(page)).toBeVisible();
	return addMenu(page);
}
/**
 * 一直按 Tab（或 `key` 给的 Shift+Tab），直到 `target` 拿到焦点；返回按了几次。只用键盘走一条路径时用它：
 * 中间经过哪些控件不重要，要的是走得到。
 */
export async function tabTo(page: Page, target: Locator, key = "Tab", limit = 40) {
	for (let presses = 1; presses <= limit; presses++) {
		await page.keyboard.press(key);
		if (await target.evaluate((el) => el === document.activeElement)) return presses;
	}
	throw new Error(`按了 ${limit} 次 ${key} 还没到`);
}
/**
 * 确认前面的按键都已处理完：按 O 开关一次大纲，等它出现又消失。按键按顺序处理，大纲出现时前面的按键要是改了画布也已经画出来了；
 * 要断言「什么也没发生」时先过这一步，不靠固定等待。焦点不能在输入框里（O 在输入框里不开大纲）。
 */
export async function afterKeys(page: Page) {
	const outline = page.getByRole("complementary", { name: "大纲" });
	await page.keyboard.press("o");
	await expect(outline).toBeVisible();
	await page.keyboard.press("o");
	await expect(outline).toHaveCount(0);
}
/** 右侧的检查器。 */
export const inspector = (page: Page) => page.getByRole("complementary", { name: "检查器" });
/** 节点的右键菜单。 */
export const nodeMenu = (page: Page) => page.getByRole("menu", { name: "节点菜单" });
/** 画布空白处的右键菜单。 */
export const paneMenu = (page: Page) => page.getByRole("menu", { name: "画布菜单" });

/** 顶栏右侧的模式切换（编辑 / 只读；运行查看也落在只读上）。 */
export const modes = (page: Page) => page.getByRole("group", { name: "模式" });

/**
 * 按 E / R 切换画布模式，等切换生效。
 *
 * 先等模式切换按钮出现再按键：页面还显示「加载场景…」时编辑器没有挂载，E / R 没有注册，按键会被丢掉。
 * 打开页面后紧接着按键的写法在 CI 上偶发失败。
 */
export async function switchMode(page: Page, mode: "edit" | "run") {
	const button = modes(page).getByRole("button", { name: mode === "run" ? /^只读/ : /^编辑/ });
	await expect(button).toBeVisible();
	await page.locator("body").press(mode === "run" ? "r" : "e");
	await expect(button).toHaveAttribute("aria-pressed", "true");
}

/** 画布上的一条连线（`chain:a->b`、`dispatch:a->b`）。 */
export const edge = (page: Page, id: string) => page.locator(`[data-edge="${id}"]`);
/** 画布上全部连线的 ID，排好序。 */
export const edges = (page: Page) =>
	page
		.locator("[data-edge]")
		.evaluateAll((els) => els.map((el) => el.getAttribute("data-edge") ?? "").sort());

/** 节点在画布坐标里的位置（React Flow 写在节点外层的 transform 上）。 */
export const nodePosition = (page: Page, id: string) =>
	page.locator(`.react-flow__node[data-id="${id}"]`).evaluate((el) => {
		const m = /translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(
			(el as HTMLElement).style.transform,
		);
		return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
	});

/**
 * 等画布的视口动画（缩放按钮、适配视图、双击缩放）停下。动画是 d3-zoom 的 transition：d3 在整个动画期间把它挂在
 * 缩放的元素上（`__transition`），结束时删掉。开始动画的事件处理函数里就挂上了，所以点击或双击返回之后立刻查，
 * 也不会漏掉刚开始的动画。
 */
export async function settleViewport(page: Page) {
	await expect
		.poll(() => page.locator(".react-flow__renderer").evaluate((el) => "__transition" in el), {
			message: "画布的视口动画没有停下",
		})
		.toBe(false);
}

/** 画布当前的缩放比例（工具条上的百分比）。 */
export const zoomLevel = async (page: Page) =>
	Number((await dock(page).getByLabel("缩放比例").textContent())?.replace("%", ""));

/** 点 `steps` 次「缩小」，每次都等视口动画停下再点下一次：每一步都从上一步的结果开始。 */
export async function zoomOut(page: Page, steps: number) {
	for (let i = 0; i < steps; i++) {
		await dock(page).getByRole("button", { name: "缩小" }).click();
		await settleViewport(page);
	}
}

/** 系统剪贴板里的文字（测试需要先授权 clipboard-read）。 */
export const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** 打开场景的编排画布，等节点 `lastNode` 和工具条出现、打开时的适配视图落定（节点位置不再变化）。 */
export async function openEditor(page: Page, id: string, lastNode = "sub_ping") {
	await page.goto(`/orchestrations/${id}`);
	await expect(nodeCard(page, lastNode)).toBeVisible();
	await expect(dock(page)).toBeVisible();
	await expect
		.poll(async () => JSON.stringify(await nodeCard(page, "entry").boundingBox()))
		.toBe(JSON.stringify(await nodeCard(page, "entry").boundingBox()));
}

/**
 * 本地草稿（localStorage，写入有 300ms 防抖）里的某个节点；还没有草稿或没有这个节点时为 undefined。
 * 刷新页面前用 `expect.poll` 等草稿写进去，不用固定等待。
 */
export const draftNode = (page: Page, scenarioId: string, nodeId: string) =>
	page.evaluate(
		([key, node]) => {
			const raw = localStorage.getItem(key);
			const draft = raw
				? (JSON.parse(raw) as { document: { nodes: ({ id: string } & Record<string, unknown>)[] } })
				: null;
			return draft?.document.nodes.find((n) => n.id === node);
		},
		[`sfly.draft.${scenarioId}`, nodeId] as const,
	);

/** 控制面上的最新版本（编辑起点）。 */
export async function headOf(cp: TestControlPlane, id: string) {
	const res = await cp.fetch(`/orchestrations/${id}/head`);
	return (await res.json()) as {
		number: number;
		document: { nodes: { id: string; inputs?: Record<string, unknown>; params?: unknown }[] };
	};
}
