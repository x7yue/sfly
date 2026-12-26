import type { AssignedTask } from "../../server/test/support/fake-agent.js";
import { loadSummary } from "./actions-support";
import { annotated, annotationBand } from "./annotation-support";
import {
	blankPoint,
	createEditorScenario,
	editorDocument,
	inspector,
	nodeCard,
	settleViewport,
	typedDocument,
	typedNodes,
	zoomOut,
	zoomPastLod,
} from "./editor-support";
import { expect, test } from "./fixtures";
import {
	createFocusScenario,
	focusDocument,
	openFocusList,
	saveVersion,
	selectMetricsTab,
	setFocusItems,
} from "./focus-support";
import { metricPackage, runningScenario } from "./monitor-scenario";
import { stoppingRun } from "./stop-subflow-scenario";
import { createScenario, publishPackage } from "./support";
import { twoAgents } from "./visual-support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test.describe("编排画布", () => {
	test.beforeEach(async ({ page, connectAgent, controlPlane }) => {
		await twoAgents(connectAgent);
		const id = await createEditorScenario(controlPlane);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});
	// 鼠标停在空白处，避免截到悬停样式与提示。
	const idle = (page: import("@playwright/test").Page) => page.mouse.move(700, 760);
	// 「添加节点」弹层从底部工具条向上展开，内容变高时浮层会移动，(700,760) 可能落进浮层、hover 到表单里的输入框：
	// 指针移到画布外层的空白内边距（左上角），并断言名称输入框不是 :hover。
	const idleOutsidePopover = async (
		page: import("@playwright/test").Page,
		input: import("@playwright/test").Locator,
	) => {
		await page.mouse.move(0, 0);
		await expect.poll(() => input.evaluate((el) => el.matches(":hover"))).toBe(false);
	};

	test("打开时适配视图", async ({ page }) => {
		await idle(page);
		await expect(page).toHaveScreenshot("editor.png");
	});

	test("选中节点与检查器", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		await page.getByRole("textbox", { name: "输入 expect" }).fill("abc");
		await page.getByRole("textbox", { name: "输入 expect" }).blur();
		await idle(page);
		await expect(page.getByText("1 处字段错误")).toBeVisible();
		await expect(page).toHaveScreenshot("editor-inspector.png");
	});

	test("拖宽后的检查器", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		const handle = page.getByRole("separator", { name: "调整检查器宽度" });
		await handle.focus();
		for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowLeft");
		// 默认视口 1920×1080 时上限是 827（凹槽 1654：min(50%×1654=827, 1654−750=904)，见 panel-resize.spec.ts）；
		// 默认宽度 400 每步 16px，按 30 次足以推到顶。
		await expect(handle).toHaveAttribute("aria-valuemax", "827");
		await expect(handle).toHaveAttribute("aria-valuenow", "827");
		// 刷新后保存的宽度仍然生效，打开时的适配视图让到拖宽后的检查器左边。
		// 不点工具条的「适配视图」再截图：它有缩放动画，画布文字的字号随缩放逐帧变化（语义缩放），
		// Chromium 的字体缓存会留下中间帧的字号，最终画面里文字的抗锯齿取决于动画碰巧经过了哪些帧，
		// 截图不稳定。打开时的适配视图没有动画。点击的效果由 panel-resize.spec.ts 的功能用例检查。
		await page.reload();
		await nodeCard(page, "fetch").click();
		await expect(handle).toHaveAttribute("aria-valuenow", "827");
		await idle(page);
		await expect(page).toHaveScreenshot("editor-inspector-wide.png");
	});

	test("引用补全与引用高亮", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		const url = page.getByRole("combobox", { name: "输入 url" });
		await url.fill(
			"curl -H 'X-Token: ${{ params.api_token }}' https://example.test/${{ params.biz_date }}/",
		);
		await page.keyboard.type("$");
		await idle(page);
		await expect(url.locator("[data-reference]")).toHaveCount(2);
		await expect(page.getByRole("listbox", { name: "可引用的值" })).toBeVisible();
		await expect(page).toHaveScreenshot("editor-references.png");
	});

	test("放大编辑弹窗", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		await page.getByRole("button", { name: "放大编辑 url" }).click();
		const dialog = page.getByRole("dialog", { name: "编辑 url" });
		const big = dialog.getByRole("combobox", { name: "输入 url（放大编辑）" });
		await big.fill(
			[
				"set -euo pipefail",
				"curl -fsS -H 'X-Token: ${{ params.api_token }}' \\",
				"  https://example.test/snap/${{ params.biz_date }}/ > snap.json",
				"echo $HOME",
				"",
			].join("\n"),
		);
		await page.keyboard.type("date=$");
		await idle(page);
		await expect(big.locator("[data-reference]")).toHaveCount(2);
		await expect(dialog.getByRole("listbox", { name: "可引用的值" })).toBeVisible();
		await expect(page).toHaveScreenshot("editor-zoom.png");
	});

	test("入口参数与 secret 参数", async ({ page }) => {
		await nodeCard(page, "entry").click();
		await idle(page);
		await page.getByLabel("默认值引用的项目密钥").fill("api-token");
		await expect(page).toHaveScreenshot("editor-entry.png");
	});

	test("子流程名称：检查器字段与警告", async ({ page }) => {
		await nodeCard(page, "sub_entry").click();
		await page.getByRole("textbox", { name: "子流程名称" }).fill("");
		await idle(page);
		await expect(page.getByText("子流程入口节点 sub_entry 没有填写名称")).toBeVisible();
		await expect(page).toHaveScreenshot("editor-subflow-name.png");
	});

	test("新建子流程：填写名称", async ({ page }) => {
		await page.getByRole("button", { name: "添加节点" }).click();
		const menu = page.getByRole("dialog", { name: "添加节点" });
		await menu.getByRole("option", { name: /子流程入口/ }).click();
		const name = menu.getByRole("textbox", { name: "子流程名称" });
		await name.fill("sub_entry");
		await idleOutsidePopover(page, name);
		await expect(menu.getByText("子流程入口节点 sub_entry 已使用名称「sub_entry」")).toBeVisible();
		await expect(page).toHaveScreenshot("editor-new-subflow.png");
	});

	test("添加异步任务：同时新建子流程", async ({ page }) => {
		await page.getByRole("button", { name: "添加节点" }).click();
		const menu = page.getByRole("dialog", { name: "添加节点" });
		await menu.getByRole("option", { name: /异步任务/ }).click();
		await menu.getByRole("checkbox", { name: "同时新建子流程" }).check();
		const name = menu.getByRole("textbox", { name: "子流程名称" });
		await name.fill("sub_entry");
		await idleOutsidePopover(page, name);
		await expect(menu.getByText("子流程入口节点 sub_entry 已使用名称「sub_entry」")).toBeVisible();
		await expect(page).toHaveScreenshot("editor-new-async.png");
	});

	test("空白处右键菜单", async ({ page }) => {
		// 左侧 248 是侧边栏：在画布凹槽里找一块真正的空白处右键。
		const blank = await blankPoint(page);
		await page.mouse.click(blank.x, blank.y, { button: "right" });
		const menu = page.getByRole("menu", { name: "画布菜单" });
		// 菜单出现后 Base UI 才把焦点移进菜单：等焦点到位再按键，否则方向键会落在画布上（选中入口节点、关掉菜单）。
		await expect(menu).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(menu.locator('[role="menuitem"][data-highlighted]')).toContainText("整理布局");
		await expect(page).toHaveScreenshot("editor-pane-menu.png");
	});

	test("节点右键菜单：复制输出引用", async ({ page }) => {
		await nodeCard(page, "fetch").click({ button: "right" });
		const menu = page.getByRole("menu", { name: "节点菜单" });
		await expect(menu).toBeVisible();
		await menu.getByRole("menuitem", { name: "复制输出引用" }).click();
		const outputs = page.getByRole("menu", { name: "复制输出引用" });
		await expect(outputs.getByRole("menuitem", { name: "status" })).toBeVisible();
		await outputs.getByRole("menuitem", { name: "status" }).hover();
		await expect(page).toHaveScreenshot("editor-node-menu.png");
	});

	test("连线右键菜单", async ({ page }) => {
		// 连线上离起点三成处右键：鼠标停在连线上（连线上没有加节点的「＋」，#816）。
		const at = await page.locator('[data-edge="chain:fetch->dispatch"]').evaluate((el) => {
			const path = el as SVGPathElement;
			const ctm = path.getScreenCTM();
			if (!ctm) throw new Error("连线不可见");
			const p = path.getPointAtLength(path.getTotalLength() * 0.3).matrixTransform(ctm);
			return { x: p.x, y: p.y };
		});
		await page.mouse.click(at.x, at.y, { button: "right" });
		const menu = page.getByRole("menu", { name: "连线菜单" });
		// 菜单出现后 Base UI 才把焦点移进菜单：等焦点到位再按键，否则方向键会落在画布上。
		await expect(menu).toBeFocused();
		await page.keyboard.press("ArrowDown");
		await expect(menu.locator('[role="menuitem"][data-highlighted]')).toContainText("断开连线");
		await expect(page).toHaveScreenshot("editor-edge-menu.png");
	});

	test("添加节点菜单：没选中节点时接在主链的链尾", async ({ page }) => {
		await page.getByRole("button", { name: "添加节点" }).click();
		const menu = page.getByRole("dialog", { name: "添加节点" });
		await expect(menu.getByText("新节点接在 ping 之后")).toBeVisible();
		await idle(page);
		await expect(page).toHaveScreenshot("editor-add-menu.png");
	});

	test("添加节点菜单：最近使用", async ({ page }) => {
		await page.evaluate(() =>
			window.localStorage.setItem(
				"sfly.addNode.recent",
				JSON.stringify([
					"package:demo-checks/http_check",
					"builtin:stop_subflow",
					"package:demo-checks/ping",
				]),
			),
		);
		await page.reload();
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await page.getByRole("button", { name: "添加节点" }).click();
		const menu = page.getByRole("dialog", { name: "添加节点" });
		await expect(menu.getByRole("group", { name: "最近使用" })).toBeVisible();
		await idle(page);
		await expect(page).toHaveScreenshot("editor-add-menu-recent.png");
	});

	test("语义缩放", async ({ page }) => {
		await zoomOut(page, 3);
		await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
		await idle(page);
		await expect(page).toHaveScreenshot("editor-zoomed-out.png");
	});
});

test("编排画布：非字符串参数的引用标签与 JSON 输入框", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await twoAgents(connectAgent);
	await publishPackage(controlPlane, { nodes: typedNodes });
	const id = await createScenario(controlPlane, "各种类型的参数", typedDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "typed").click();
	await expect(page.getByRole("group", { name: "输入 count" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "输入 options" })).toBeVisible();
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-reference-chip.png");
});

test("编排画布：检查器参数标签页里输入的说明", async ({ page, controlPlane, connectAgent }) => {
	await twoAgents(connectAgent);
	const described = {
		count: "重试的次数，0 表示不重试",
		ratio: "采样比例，0 到 1 之间；超出范围按最近的边界取",
		level: "low 只记录失败，high 记录每次请求",
	} as const;
	await publishPackage(controlPlane, {
		nodes: typedNodes.map((node) =>
			node.name === "typed"
				? {
						...node,
						inputs: {
							...node.inputs,
							properties: Object.fromEntries(
								Object.entries(node.inputs.properties).map(([name, schema]) => [
									name,
									name in described
										? { ...schema, description: described[name as keyof typeof described] }
										: schema,
								]),
							),
						},
					}
				: node,
		),
	});
	const id = await createScenario(controlPlane, "带说明的参数", typedDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "typed").click();
	await expect(page.getByText(described.ratio)).toBeVisible();
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-inspector-input-docs.png");
});

/** demo-checks：http_check 的输出有的写了说明，有的没写。 */

const documentedOutputs = [
	{
		name: "http_check",
		title: "HTTP 检查",
		entry: "demo_checks.http:http_check",
		inputs: {
			type: "object",
			properties: { url: { type: "string" }, expect: { type: "integer", default: 200 } },
			required: ["url"],
			order: ["url", "expect"],
		},
		outputs: {
			type: "object",
			properties: {
				status: { type: "integer", description: "HTTP 状态码" },
				report: {
					type: "string",
					description: "检查报告的文字，包含每一步的耗时；响应超时时只有失败原因，没有耗时",
				},
				body_file: { type: "string" },
			},
		},
	},
	{
		name: "ping",
		title: "ping",
		entry: "demo_checks.http:ping_host",
		inputs: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
		outputs: { type: "object", properties: { alive: {} } },
	},
];

test("编排画布：检查器「说明与指标」里输出的说明", async ({ page, controlPlane, connectAgent }) => {
	await twoAgents(connectAgent);
	await publishPackage(controlPlane, { nodes: documentedOutputs });
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "fetch").click();
	await page.getByRole("tab", { name: "说明与指标" }).click();
	await expect(page.getByRole("table", { name: "输出" })).toBeVisible();
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-inspector-output-docs.png");
});

test("编排画布：引用补全里输出的说明", async ({ page, controlPlane, connectAgent }) => {
	await twoAgents(connectAgent);
	await publishPackage(controlPlane, { nodes: documentedOutputs });
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "ping").click();
	await page.getByRole("combobox", { name: "输入 host" }).fill("");
	await page.keyboard.type("$");
	const list = page.getByRole("listbox", { name: "可引用的值" });
	await expect(list).toBeVisible();
	// 列表有最大高度，前面的入口参数（secret 参数那一行类型说明换行，更高）会把输出挤到可见区以下：
	// 先把要拍的输出（fetch 的 status 和它后面的 report，各有一条说明）滚进可见区，并断言两条说明在视口里看得见，
	// 不然这张图拍不到它要守的东西。
	await list
		.getByRole("option", { name: /nodes\.fetch\.outputs\.status/ })
		.scrollIntoViewIfNeeded();
	await expect(list.getByText("检查报告的文字，包含每一步的耗时")).toBeInViewport({ ratio: 1 });
	await expect(list.getByText("HTTP 状态码")).toBeInViewport({ ratio: 1 });
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-reference-output-docs.png");
});

test.describe("编排画布：节点的备注", () => {
	const notes = {
		fetch: "每天 8 点拉取快照\n超时设为 600 秒：镜像很大，冷启动要 5 分钟",
		ping: "先确认 fetch 的结果",
	};
	test.beforeEach(async ({ page, controlPlane, connectAgent }) => {
		await twoAgents(connectAgent);
		await publishPackage(controlPlane);
		const id = await createScenario(controlPlane, "带备注的场景", {
			...editorDocument,
			nodes: editorDocument.nodes.map((n) =>
				n.id === "fetch" || n.id === "ping" ? { ...n, note: notes[n.id] } : n,
			),
		});
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});

	test("卡片头部的备注图标，检查器顶部的备注", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		await expect(page.getByRole("textbox", { name: "备注" })).toHaveValue(notes.fetch);
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-node-notes.png");
	});

	test("悬停备注图标显示全文", async ({ page }) => {
		// 打开时的适配视图在新壳层里缩到 51%，处于只留关键信息的 LOD 档，备注图标被藏起来：放大到 LOD 档以上再悬停。
		// 视觉用例默认减少动效，缩放直接跳到终点，图标不会移动。
		await zoomPastLod(page);
		await nodeCard(page, "fetch").locator('[data-slot="note-icon"]').hover();
		await expect(page.getByRole("tooltip")).toHaveText(notes.fetch);
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-node-note-tooltip.png");
	});

	test("缩小后图标仍在", async ({ page }) => {
		await zoomOut(page, 3);
		await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-node-notes-zoomed-out.png");
	});
});

test.describe("编排画布：注释框", () => {
	test.beforeEach(async ({ page, controlPlane, connectAgent }) => {
		await twoAgents(connectAgent);
		await publishPackage(controlPlane);
		const id = await createScenario(
			controlPlane,
			"带注释框的场景",
			annotated([
				{ id: "annotation_1", title: "派发对账", nodes: ["dispatch", "sub_entry"] },
				{
					id: "annotation_2",
					title: "收尾：通知和对账子流程",
					nodes: ["ping"],
					subflows: ["sub_entry"],
				},
				// 备注放在不和别的框交叠的框上：交叠的框，后画的那个的标题会压在前一个框的备注上（#337 同一类）。
				{
					id: "annotation_3",
					title: "拉取快照",
					note: "先拉取当天的快照，再派发对账",
					nodes: ["entry", "fetch"],
				},
			]),
		);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});

	test("注释框和子流程区域交叠，选中其中一个", async ({ page }) => {
		await annotationBand(page, "收尾：通知和对账子流程").click();
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-annotations.png");
	});

	test("左侧的大纲：按注释框分组，小地图上画出注释框", async ({ page }) => {
		const tools = page.getByRole("toolbar", { name: "画布工具" });
		await tools.getByRole("button", { name: "大纲" }).click();
		// 小地图默认收起（#820）：这张图要看小地图上的注释框，打开它。
		await tools.getByRole("button", { name: "小地图" }).click();
		await expect(page.locator(".react-flow__minimap")).toBeVisible();
		await expect(page.getByRole("complementary", { name: "大纲" })).toBeVisible();
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-outline.png");
	});

	test("缩小后的标题", async ({ page }) => {
		await zoomOut(page, 3);
		await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-annotations-zoomed-out.png");
	});
});

test.describe("编排画布：注释框的成员", () => {
	test.beforeEach(async ({ page, controlPlane, connectAgent }) => {
		await twoAgents(connectAgent);
		await publishPackage(controlPlane);
		// fetch 和 ping 是成员，夹在中间的 dispatch 不是；子流程在框外。
		const id = await createScenario(
			controlPlane,
			"带注释框的场景",
			annotated([{ id: "annotation_1", title: "首尾两步", nodes: ["fetch", "ping"] }]),
		);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});

	test("选中注释框：成员高亮，框里夹着的非成员节点变淡", async ({ page }) => {
		await annotationBand(page, "首尾两步").click();
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-annotation-members-selected.png");
	});

	test("悬停注释框的标题带（没有选中）", async ({ page }) => {
		await annotationBand(page, "首尾两步").hover();
		await expect(page).toHaveScreenshot("editor-annotation-members-hovered.png");
	});

	test("拖动夹在框里的非成员：框高亮，卡片下面写着松手会加入", async ({ page }) => {
		const card = await nodeCard(page, "dispatch").boundingBox();
		if (!card) throw new Error("没有 dispatch 的卡片");
		await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
		await page.mouse.down();
		await page.mouse.move(card.x + card.width / 2 + 24, card.y + card.height / 2 + 30, {
			steps: 6,
		});
		await expect(
			page.getByRole("status").filter({ hasText: "松手加入「首尾两步」" }),
		).toBeVisible();
		await expect(page).toHaveScreenshot("editor-annotation-drop.png");
		await page.mouse.up();
	});

	test("多选节点：上方的工具条", async ({ page }) => {
		await nodeCard(page, "entry").click();
		await nodeCard(page, "dispatch").click({ modifiers: ["ControlOrMeta"] });
		await expect(page.getByRole("toolbar", { name: "选中节点的工具条" })).toBeVisible();
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-selection-toolbar.png");
	});
});

test("编排画布：检查器「说明与指标」", async ({ page, controlPlane, connectAgent }) => {
	await twoAgents(connectAgent);
	await publishPackage(controlPlane, metricPackage());
	const id = await createScenario(controlPlane, "日终数据处理", editorDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "fetch").click();
	await page.getByRole("tab", { name: "说明与指标" }).click();
	await expect(page.getByRole("list", { name: "图表" })).toBeVisible();
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-inspector-metrics.png");
});

test("编排画布：检查器「说明与指标」里的关注开关（已按下、禁用，名额已满且含失效的项）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	await twoAgents(connectAgent);
	const id = await createFocusScenario(controlPlane);
	await setFocusItems(controlPlane, id, [
		...["延迟", "吞吐", "请求数", "errors"].map((chart) => ({ node_id: "fetch", chart })),
		...["延迟", "吞吐"].map((chart) => ({ node_id: "fetch2", chart })),
		...["level", "total"].map((chart) => ({ node_id: "ping", chart })),
	]);
	await saveVersion(controlPlane, id, 1, {
		...focusDocument,
		nodes: focusDocument.nodes.filter((n) => n.id !== "ping"),
		edges: focusDocument.edges.filter((e) => e.to !== "ping"),
	});
	await page.goto(`/orchestrations/${id}`);
	await expect(nodeCard(page, "fetch2")).toBeVisible();
	await selectMetricsTab(page, "fetch2");
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-inspector-focus-toggles.png");
});

test("编排画布：场景设置的「关注项」页（排序列表、最后修改、失效的项）", async ({
	page,
	controlPlane,
}) => {
	const id = await createFocusScenario(controlPlane);
	const throughput = { node_id: "fetch", chart: "吞吐", title: "母单量" };
	const rejects = { node_id: "fetch2", chart: "errors", title: "拒单数" };
	const latency = { node_id: "fetch", chart: "延迟", title: "下单延迟" };
	const rest = [
		{ node_id: "fetch2", chart: "请求数" },
		{ node_id: "ping", chart: "level" },
	];
	await setFocusItems(controlPlane, id, [throughput, rejects, latency, ...rest], "lin");
	// 最后一次修改：lin 把「下单延迟」移到第 2 位。
	await setFocusItems(controlPlane, id, [throughput, latency, rejects, ...rest], "lin");
	// 第 2 版去掉了 ping，它的关注项失效。
	await saveVersion(controlPlane, id, 1, {
		...focusDocument,
		nodes: focusDocument.nodes.filter((n) => n.id !== "ping"),
		edges: focusDocument.edges.filter((e) => e.to !== "ping"),
	});
	await openFocusList(page, id, "fetch2");
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-scene-focus-list.png");
});

test("编排画布：运行状态（选中失败尝试后重试中的节点）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId } = await runningScenario(controlPlane, connectAgent, clock);
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "running");
	// 跟随执行把镜头平移到执行中的节点（缩放正好到 100%）：等平移停下再点节点，点击会打断还在进行的平移。
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute("style", /scale\(1\)/);
	await nodeCard(page, "verify").click();
	await expect(page.getByTestId("run-attempts")).toHaveText("2");
	for (const id of ["fetch", "verify", "probe"]) {
		await expect(nodeCard(page, id).locator("[data-sparkline]")).toBeVisible();
	}
	// verify 声明的图表：level 是折线（画出来），total 是数值卡。
	await expect(inspector(page).locator('[data-node-chart] svg[role="img"]')).toHaveCount(1);
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-run-state.png", {
		mask: [
			page.getByTestId("canvas-run").locator(".font-mono").first(),
			page.getByTestId("run-summary").locator("dd").first(),
		],
	});
});

test("编排画布：运行状态（检查器的「正在做」和「动作」：计数、上限说明、折行的失败原因）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, scenarioId, agent, tasks } = await runningScenario(
		controlPlane,
		connectAgent,
		clock,
	);
	agent.actionSummary(tasks.verify as AssignedTask, loadSummary(agent, clock.now().getTime()));
	await agent.sync();
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(nodeCard(page, "verify")).toHaveAttribute("data-run", "running");
	// 跟随执行把镜头平移到执行中的节点（缩放正好到 100%）：等平移停下再点节点，点击会打断还在进行的平移。
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute("style", /scale\(1\)/);
	await nodeCard(page, "verify").click();
	const area = page.getByRole("region", { name: "动作", exact: true });
	await expect(area.getByRole("table")).toContainText("1,284,819");
	// 从「正在做」的标题起往下看：摘要已经滚出去，正在做、动作区和前几个失败都在。
	await page
		.getByRole("region", { name: "正在做" })
		.getByRole("heading")
		.evaluate((el) => el.scrollIntoView({ block: "start" }));
	await page.mouse.move(700, 760);
	// 摘要滚出去了，只有顶栏里的运行编号要遮住。
	await expect(page).toHaveScreenshot("editor-run-actions.png", {
		mask: [page.getByTestId("canvas-run").locator(".font-mono").first()],
	});
});

/** 几个节点有显示名称：一个正常，一个 40 个字符（卡片上被截断），一个是异步任务。 */

const displayNamedDocument = {
	...editorDocument,
	nodes: editorDocument.nodes.map((node) => {
		const names: Record<string, string> = {
			fetch: "创建测试用户",
			dispatch: "派发对账子流程",
			ping: "一二三四五六七八九十".repeat(4),
		};
		return node.id in names ? { ...node, display_name: names[node.id] } : node;
	}),
};

test.describe("编排画布：显示名称", () => {
	test.beforeEach(async ({ page, connectAgent, controlPlane }) => {
		await twoAgents(connectAgent);
		await publishPackage(controlPlane);
		const id = await createScenario(controlPlane, "日终数据处理", displayNamedDocument);
		await page.goto(`/orchestrations/${id}`);
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await expect(page.getByRole("toolbar", { name: "画布工具" })).toBeVisible();
	});

	test("卡片标题、头部的原标题、被截断的名称与检查器顶部的输入框", async ({ page }) => {
		await nodeCard(page, "fetch").click();
		await expect(page.getByRole("textbox", { name: "显示名称" })).toHaveValue("创建测试用户");
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-display-names.png");
	});

	test("语义缩放：缩小后显示名称仍然看得清", async ({ page }) => {
		await zoomOut(page, 3);
		await expect(page.locator("[data-lod]")).toHaveAttribute("data-lod", "true");
		await page.mouse.move(700, 760);
		await expect(page).toHaveScreenshot("editor-display-names-zoomed-out.png");
	});
});

test("编排画布：运行状态（子流程被停止）", async ({ page, controlPlane, connectAgent, clock }) => {
	const { runId, scenarioId, finish } = await stoppingRun(controlPlane, connectAgent, clock);
	await finish();
	await page.clock.setFixedTime(clock.now());
	await page.goto(`/orchestrations/${scenarioId}?run=${runId}`);
	await expect(nodeCard(page, "watch")).toHaveAttribute("data-run", "stopped");
	// 等打开画布后的适配视图动画停下再点节点：点击会打断还在进行的平移，镜头会停在差半个像素的位置。
	await settleViewport(page);
	await nodeCard(page, "watch").click();
	await expect(page.getByTestId("run-summary")).toContainText("agent-a");
	await page.mouse.move(700, 760);
	await expect(page).toHaveScreenshot("editor-run-state-stopped.png", {
		mask: [
			page.getByTestId("canvas-run").locator(".font-mono").first(),
			page.getByTestId("run-summary").locator("dd").first(),
		],
	});
});
