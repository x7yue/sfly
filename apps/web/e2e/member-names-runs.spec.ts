import type { Locator } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import { AgentUpdateState, ErrorKind } from "../../server/test/support/fake-agent.js";
import {
	editHeadDocument,
	renamePresetInDb,
	renameScenarioInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { stubSessionList } from "./assistant-support";
import { expect, test } from "./fixtures";
import { Coverage, expectField, expectFieldAttribute, memberField } from "./member-fields";
import { metricPackage, openMonitor } from "./monitor-scenario";
import { createRunPreset } from "./run-presets-support";
import { createScenario, publishPackage } from "./support";
import { expectNoUnsafeText, HOSTILE, writtenOutOn } from "./untrusted-support";

// 成员写的名称和正文（#714 第 2 部分）在运行相关的页面：库里的旧值（直接写进库里造，接口现在会拒绝）在每个区域里先定位到
// 这个字段的值的可见转写（`expectField`），再查这个区域里没有原样的有害字符。字段的值带三类字符：开头的零宽连接符（看位置的）、
// 制表符或换行（排版的）、零宽空格（无条件拒绝的）。用例末尾核对「字段 × 区域」表每格都断言过。

const BIDI = "U+202E";
/** 「立即更新失败」、助手页那一条用：别人写的原因（方向控制字符、零宽字符）。 */
const bad = (label: string) => `${label}${HOSTILE.bidi}gpj ${HOSTILE.zeroWidth}隐`;

const ping = (id: string, display_name: string) => ({
	id,
	kind: "package",
	package: "demo-checks",
	node: "ping",
	inputs: { host: id },
	display_name,
});

/** 主链 entry → 准备 → 派发（异步任务）→ 复核；子流程「对账」里一个节点。 */
const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "cluster", type: "string", default: "a" }] },
		ping("prepare", "准备"),
		{ id: "spawn", kind: "async", params: {} },
		ping("check", "复核"),
		{ id: "sub", kind: "subflow_entry", name: "对账", params: [] },
		ping("sub_ping", "勾稽"),
	],
	edges: [
		{ from: "entry", to: "prepare", kind: "chain" },
		{ from: "prepare", to: "spawn", kind: "chain" },
		{ from: "spawn", to: "check", kind: "chain" },
		{ from: "spawn", to: "sub", kind: "dispatch" },
		{ from: "sub", to: "sub_ping", kind: "chain" },
	],
	packages: { "demo-checks": "1.2.0" },
};

const NAME = memberField("scenario.name", "场景名", "日终");
const DESCRIPTION = memberField("scenario.description", "场景说明", "收盘后跑");
const CHECK = memberField("node.display_name", "失败节点的显示名称", "复核");
const SUB_NODE = memberField("node.display_name", "子流程里节点的显示名称", "勾稽");
const SUBFLOW = memberField("subflow.name", "子流程名称", "对账");
const PRESET = memberField("preset.name", "运行预设的名称", "甲集群");
const PARAM_DESCRIPTION = memberField("param.description", "参数说明", "集群说明");
const PRESET_DESCRIPTION = memberField("preset.description", "运行预设的说明", "预设说明");
const PRESET_VALUE = memberField("param.value", "预设参数的值", "参数值");
const PRESET_EDITOR = memberField("account.name", "预设的最后修改人", "编辑人");

test("运行抽屉、控制台、运行监控（概览、时间线、预设、取消的弹窗）、运行记录、Agent 页的任务格：场景名和说明、显示名称、子流程名称、预设名称、参数说明", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const coverage = new Coverage([
		[NAME, "运行抽屉的标题"],
		[DESCRIPTION, "运行抽屉的说明"],
		[PARAM_DESCRIPTION, "运行抽屉的参数说明"],
		[PRESET, "运行抽屉的预设下拉"],
		[PRESET, "预设管理对话框的列表"],
		[PRESET_DESCRIPTION, "预设管理对话框的列表"],
		[PRESET_VALUE, "预设管理对话框的列表"],
		[PRESET_EDITOR, "预设管理对话框的列表"],
		[PRESET, "预设管理对话框的编辑按钮"],
		[PRESET, "删除预设的确认框"],
		[NAME, "控制台的运行块"],
		[SUBFLOW, "控制台的运行块"],
		[SUB_NODE, "控制台的运行块"],
		[CHECK, "概览的失败区域"],
		[SUBFLOW, "概览的链路"],
		[CHECK, "时间线的节点行"],
		[SUBFLOW, "时间线的链行"],
		[PRESET, "顶栏的运行预设"],
		[SUB_NODE, "取消运行的弹窗"],
		[NAME, "运行记录的卡片"],
		[SUBFLOW, "运行记录的卡片"],
		[NAME, "运行记录的场景筛选"],
		[SUB_NODE, "Agent 页的任务格"],
		[NAME, "Agent 页的任务格"],
		[SUBFLOW, "Agent 页的任务格"],
		[SUB_NODE, "Agent 页任务格的读屏名称"],
	]);
	const region = (name: string, locator: Locator) => ({ name, locator });

	const agent = await connectAgent({
		name: "agent-a",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane, metricPackage());
	const id = await createScenario(controlPlane, "日终数据处理", SCENARIO);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "check") node.display_name = CHECK.value;
			if (node.id === "sub_ping") node.display_name = SUB_NODE.value;
			if (node.id === "sub") node.name = SUBFLOW.value;
			if (node.id === "entry") {
				const [param] = node.params as { description?: string }[];
				if (param) param.description = PARAM_DESCRIPTION.value;
			}
		}
	});
	await renameScenarioInDb(controlPlane.database.url, id, NAME.value, DESCRIPTION.value);
	const preset = await createRunPreset(controlPlane, id, {
		name: "A 集群",
		params: [{ name: "cluster", value: PRESET_VALUE.value }],
	});
	await renamePresetInDb(
		controlPlane.database.url,
		preset,
		PRESET.value,
		PRESET_DESCRIPTION.value,
		PRESET_EDITOR.value,
	);

	// 运行抽屉：标题（场景名）、说明（多行的正文）、参数说明（多行的正文）、预设的下拉。
	await page.goto("/orchestrations");
	await page.getByRole("article").getByRole("button", { name: "运行", exact: true }).click();
	const drawer = page.getByRole("dialog");
	await expect(drawer.getByRole("combobox").first()).toBeVisible();
	await expectField(
		page,
		coverage,
		region("运行抽屉的标题", drawer.locator('[data-slot="sheet-title"]')),
		NAME,
	);
	await expectField(
		page,
		coverage,
		region("运行抽屉的说明", drawer.locator('[data-slot="sheet-description"]')),
		DESCRIPTION,
	);
	await expectField(
		page,
		coverage,
		region("运行抽屉的参数说明", drawer.locator("form")),
		PARAM_DESCRIPTION,
	);
	await expectField(
		page,
		coverage,
		region("运行抽屉的预设下拉", drawer.getByRole("combobox").first()),
		PRESET,
	);

	// 运行抽屉的「管理预设」：预设管理对话框的列表（名称、说明、预设参数的值、最后修改人）、编辑按钮的读屏名称、删除的确认框。
	await drawer.getByRole("combobox").first().selectOption({ label: "管理预设…" });
	const manage = page.getByRole("dialog", { name: "运行预设" });
	const presetList = manage.getByRole("list", { name: "运行预设" });
	await expect(presetList).toBeVisible();
	for (const field of [PRESET, PRESET_DESCRIPTION, PRESET_VALUE, PRESET_EDITOR]) {
		await expectField(page, coverage, region("预设管理对话框的列表", presetList), field);
	}
	const edit = presetList.getByRole("button", { name: /^编辑 / });
	await expectFieldAttribute(
		coverage,
		region("预设管理对话框的编辑按钮", edit),
		"aria-label",
		PRESET,
	);
	await presetList.getByRole("button", { name: /^删除 / }).click();
	await expectField(
		page,
		coverage,
		region(
			"删除预设的确认框",
			page.getByRole("dialog").getByRole("heading", { name: /删除运行预设/ }),
		),
		PRESET,
	);
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");

	const res = await controlPlane.fetch(`/orchestrations/${id}/runs`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("tester") },
		body: JSON.stringify({ params: {}, preset }),
	});
	expect(res.status, await res.clone().text()).toBe(201);
	const { id: runId } = (await res.json()) as { id: string };
	await agent.succeed(await agent.nextAssign());
	const tasks = new Map<string, Awaited<ReturnType<typeof agent.nextAssign>>>();
	for (let i = 0; i < 2; i++) {
		const task = await agent.nextAssign();
		tasks.set(task.nodeId, task);
	}
	clock.advance(3000);
	await agent.fail(tasks.get("check") as never, "复核没过", ErrorKind.NODE_ERROR);
	// 子流程里的节点还在执行：控制台的运行块、Agent 页的任务格里有它，取消的弹窗列出它。
	clock.advance(1000);

	await page.clock.setFixedTime(clock.now());
	await page.goto("/");
	const running = page.getByRole("region", { name: "正在运行" });
	await expect(running).toBeVisible();
	for (const field of [NAME, SUBFLOW, SUB_NODE]) {
		await expectField(page, coverage, region("控制台的运行块", running), field);
	}

	await page.goto(`/runs/${runId}?view=overview`);
	await expect(page.getByRole("heading", { name: "链路", level: 2, exact: true })).toBeVisible();
	await expectField(
		page,
		coverage,
		region("概览的失败区域", page.getByTestId("failure-area")),
		CHECK,
	);
	await expectField(
		page,
		coverage,
		region("概览的链路", page.getByRole("list", { name: "各链进度" })),
		SUBFLOW,
	);

	await openMonitor(page, clock, runId, "check", "attempts");
	await expectField(
		page,
		coverage,
		region("时间线的节点行", page.locator('[data-node-row="check"]')),
		CHECK,
	);
	await expectField(
		page,
		coverage,
		region("时间线的链行", page.locator("[data-chain-row]").filter({ hasText: "子流程" })),
		SUBFLOW,
	);
	await expectField(
		page,
		coverage,
		region("顶栏的运行预设", page.locator("button", { hasText: "预设：" }).first()),
		PRESET,
	);

	// 取消运行的弹窗：列出受影响的节点（执行中的子流程节点）。
	await page.getByRole("button", { name: "取消运行" }).first().click();
	const cancel = page.getByRole("dialog");
	const impact = cancel.getByRole("list", { name: "取消的影响" });
	await expect(impact).toBeVisible();
	await expectField(page, coverage, region("取消运行的弹窗", impact), SUB_NODE);
	await page.keyboard.press("Escape");

	await page.goto("/runs");
	const card = page.getByLabel(`运行 ${runId.slice(0, 8)}`).first();
	await expect(card).toBeVisible();
	await expectField(page, coverage, region("运行记录的卡片", card), NAME);
	await expectField(page, coverage, region("运行记录的卡片", card), SUBFLOW);
	await expectField(
		page,
		coverage,
		region("运行记录的场景筛选", page.getByRole("combobox", { name: "场景" })),
		NAME,
	);

	await page.goto("/agents");
	const slot = page.locator('li[aria-label^="节点 "]').first();
	await expect(slot).toBeVisible();
	for (const field of [SUB_NODE, NAME, SUBFLOW]) {
		await expectField(page, coverage, region("Agent 页的任务格", slot), field);
	}
	await expectFieldAttribute(
		coverage,
		region("Agent 页任务格的读屏名称", slot),
		"aria-label",
		SUB_NODE,
	);
	await agent.succeed(tasks.get("sub_ping") as never);
	coverage.verify();
});

test("#714 评论里另外两处不可信文字：「立即更新失败」的原因、助手页工作台不可用的原因（工作台的名字是 Agent 报的）", async ({
	page,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-waiting", agentVersion: "1.2.2" });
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
			body: JSON.stringify({ error: { code: "unavailable", message: bad("Agent 没有应答") } }),
		}),
	);
	await page.goto("/agents");
	await page.getByRole("button", { name: "立即更新" }).click();
	const dialog = page.getByRole("dialog", { name: /立即更新/ });
	await dialog.getByRole("button", { name: "立即更新" }).click();
	await expect(dialog.getByRole("alert")).toContainText("立即更新失败：");
	await expectNoUnsafeText(page, dialog, "立即更新失败的确认框：");
	expect(await writtenOutOn(page, dialog)).toContain(BIDI);

	await stubSessionList(page, {
		ready: false,
		workbench: bad("bench"),
		exposure: null,
		problems: [{ kind: "workbench_offline", message: "工作台的 Agent 不在线" }],
	});
	await page.goto("/sessions");
	const readiness = page.getByTestId("readiness");
	await expect(readiness.getByTestId("readiness-problem")).toHaveCount(1);
	await expectNoUnsafeText(page, readiness, "助手页的就绪状态：");
	expect(await writtenOutOn(page, readiness)).toContain(BIDI);
});
