import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import { AgentUpdateState, ErrorKind } from "../../server/test/support/fake-agent.js";
import {
	editHeadDocument,
	renamePresetInDb,
	renameScenarioInDb,
} from "../../server/test/support/legacy-artifacts.js";
import { stubSessionList } from "./assistant-support";
import { expect, test } from "./fixtures";
import { metricPackage, openMonitor } from "./monitor-scenario";
import { createRunPreset } from "./run-presets-support";
import { createScenario, publishPackage } from "./support";
import { expectNoUnsafeText, HOSTILE, writtenOutOn } from "./untrusted-support";

// 成员写的名称（#714）在运行相关的页面：场景的名称、节点的显示名称、子流程的名称、运行预设的名称。库里的旧值（直接写进库里造，
// 接口现在会拒绝）照 #699 的做法显示，页面上（文字和属性里）一个有害字符都不原样留下。每个区域打开一次，查整页。

const BIDI = "U+202E";
/** 一个成员写的名字：方向控制字符、零宽字符。 */
const bad = (label: string) => `${label}${HOSTILE.bidi}gpj ${HOSTILE.zeroWidth}隐`;

async function expectWrittenOut(page: Page) {
	const written = await writtenOutOn(page);
	expect(written, `页面上写出来的字符：${written.join(" ")}`).toContain(BIDI);
}

const ping = (id: string, display_name: string) => ({
	id,
	kind: "package",
	package: "demo-checks",
	node: "ping",
	inputs: { host: id },
	display_name,
});

/** 主链 entry → 准备 → 派发（异步任务）→ 检查；子流程「对账」里一个节点。 */
const SCENARIO = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [{ name: "cluster", type: "string", default: "a" }] },
		ping("prepare", "准备"),
		{ id: "spawn", kind: "async", params: {} },
		ping("check", "检查"),
		{ id: "sub", kind: "subflow_entry", name: "对账", params: [] },
		ping("sub_ping", "对账检查"),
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

test("运行抽屉、控制台、运行监控（概览、详情、取消的弹窗）、画布的运行状态、运行记录、Agent 页：场景名、显示名称、子流程名称、预设名称", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-a",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
	});
	await publishPackage(controlPlane, metricPackage());
	const id = await createScenario(controlPlane, "日终数据处理", SCENARIO);
	await editHeadDocument(controlPlane.database.url, id, (doc) => {
		for (const node of doc.nodes) {
			if (node.id === "prepare") node.display_name = bad("准备");
			if (node.id === "check") node.display_name = bad("检查");
			if (node.id === "sub_ping") node.display_name = bad("对账检查");
			if (node.id === "sub") node.name = bad("对账");
		}
	});
	await renameScenarioInDb(controlPlane.database.url, id, bad("日终"), bad("每天收盘后跑"));
	const preset = await createRunPreset(controlPlane, id, {
		name: "A 集群",
		params: [{ name: "cluster", value: "a" }],
	});
	await renamePresetInDb(controlPlane.database.url, preset, bad("A 集群"));

	// 运行抽屉：标题（场景名）、说明、预设的下拉。
	await page.goto("/orchestrations");
	await page.getByRole("article").getByRole("button", { name: "运行", exact: true }).click();
	const drawer = page.getByRole("dialog");
	await expect(drawer.getByRole("combobox").first()).toBeVisible();
	await expectNoUnsafeText(page, drawer, "运行抽屉：");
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
	await agent.fail(tasks.get("check") as never, "检查没过", ErrorKind.NODE_ERROR);
	// 子流程里的节点还在执行：控制台的运行块、格子、Agent 页的任务里有它。
	clock.advance(1000);

	await page.clock.setFixedTime(clock.now());
	await page.goto("/");
	await expect(page.getByRole("region", { name: "正在运行" })).toBeVisible();
	await expectNoUnsafeText(page, undefined, "控制台：");
	await expectWrittenOut(page);

	await page.goto(`/runs/${runId}?view=overview`);
	await expect(page.getByRole("heading", { name: "链路", level: 2, exact: true })).toBeVisible();
	await expectNoUnsafeText(page, undefined, "运行监控的概览：");
	await expectWrittenOut(page);

	for (const tab of ["attempts", "logs"] as const) {
		await openMonitor(page, clock, runId, "check", tab);
		await expect(page.getByRole("region", { name: "底部面板" })).toBeVisible();
		await expectNoUnsafeText(page, undefined, `运行监控的详情（${tab}）：`);
	}
	await expectWrittenOut(page);

	// 取消运行的弹窗：列出受影响的节点。
	await page.getByRole("button", { name: "取消运行" }).first().click();
	const cancel = page.getByRole("dialog");
	await expect(cancel.getByRole("list", { name: "取消的影响" })).toBeVisible();
	await expectNoUnsafeText(page, cancel, "取消运行的弹窗：");
	await page.keyboard.press("Escape");

	await page.goto("/runs");
	await expect(page.getByText(runId.slice(0, 8)).first()).toBeVisible();
	await expectNoUnsafeText(page, undefined, "运行记录：");
	await expectWrittenOut(page);

	// 画布的「运行状态」模式：卡片、检查器的标题（节点的显示名称）。
	await page.goto(`/orchestrations/${id}?run=${runId}`);
	await expect(page.locator('[data-node-id="check"]')).toBeVisible();
	await page.locator('[data-node-id="check"]').click();
	await expect(page.getByRole("complementary", { name: "检查器" })).toBeVisible();
	await expectNoUnsafeText(page, undefined, "运行状态模式：");

	await page.goto("/agents");
	await expect(page.getByText("agent-a").first()).toBeVisible();
	await expectNoUnsafeText(page, undefined, "Agent 页：");
	await agent.succeed(tasks.get("sub_ping") as never);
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
