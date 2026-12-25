import type { Page } from "@playwright/test";
import type { TestControlPlane } from "../../server/test/support/test-control-plane.js";
import { inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { storeOverLimit } from "./stored-over-limit-support";
import { box, createScenario, publishPackage } from "./support";

// 检查器里的字段：长参数名、校验的时机、保存被拦下时的焦点、开关旁的文字。

const uploadNodes = [
	{
		name: "upload",
		title: "上传",
		entry: "demo_checks.upload:run",
		inputs: {
			type: "object",
			properties: {
				release_file: { type: "string" },
				request_timeout_ms_for_upload_retries: { type: "integer" },
				mode: { enum: ["fast", "safe"] },
			},
			required: ["release_file"],
		},
		outputs: { type: "object", properties: {} },
	},
];

const uploadDocument = {
	default_agent: "agent-linux",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			params: [{ name: "who", type: "string", required: false, secret: false }],
		},
		{
			id: "upload",
			kind: "package",
			package: "demo-checks",
			node: "upload",
			position: { x: 300, y: 0 },
			inputs: { release_file: "a.zip" },
		},
	],
	edges: [{ from: "entry", to: "upload", kind: "chain" }],
	packages: { "demo-checks": "1.2.0" },
};

async function openUpload(page: Page, controlPlane: TestControlPlane) {
	await publishPackage(controlPlane, { nodes: uploadNodes });
	const id = await createScenario(controlPlane, "上传发布", uploadDocument);
	await openEditor(page, id, "upload");
	await nodeCard(page, "upload").click();
	return inspector(page);
}

test("参数名置顶、控件全宽：必填星号看得见，长名称不截断；有行内按钮的字段控件与输入框左右对齐", async ({
	page,
	controlPlane,
}) => {
	const panel = await openUpload(page, controlPlane);
	const required = panel.locator("label", { hasText: "release_file" });
	const long = panel.locator("label", { hasText: "request_timeout_ms_for_upload_retries" });

	await expect(required).toContainText("release_file*");
	for (const label of [required, long]) {
		await expect(label).toBeVisible();
		expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	}

	// 1920×1080 检查器改造：标签置顶、控件全宽。两条标签左对齐，各自在控件上方。
	const frame = panel.locator('[data-slot="reference-editor"]').first();
	const input = panel.getByRole("textbox", { name: "输入 request_timeout_ms_for_upload_retries" });
	const [requiredLabel, longLabel, frameBox, inputBox] = await Promise.all([
		box(required),
		box(long),
		box(frame),
		box(input),
	]);
	expect(requiredLabel.x).toBeCloseTo(longLabel.x, 0);
	expect(requiredLabel.y + requiredLabel.height).toBeLessThanOrEqual(frameBox.y);
	expect(longLabel.y + longLabel.height).toBeLessThanOrEqual(inputBox.y);
	// 控件占满同一列：外框与输入框左右对齐（行内的 ƒ / 放大编辑按钮不会把控件挤出列）。
	expect(frameBox.x).toBeCloseTo(inputBox.x, 0);
	expect(frameBox.x + frameBox.width).toBeCloseTo(inputBox.x + inputBox.width, 0);
});

test("输入到一半不报错：第一次失焦才显示，错误文字与输入框关联，之后随输入更新", async ({
	page,
	controlPlane,
}) => {
	const panel = await openUpload(page, controlPlane);
	const timeout = panel.getByRole("textbox", {
		name: "输入 request_timeout_ms_for_upload_retries",
	});
	const error = panel.getByText("需要整数");

	await timeout.click();
	await page.keyboard.type("1.5");
	await expect(timeout).toHaveValue("1.5");
	await expect(error).toHaveCount(0);
	await expect(timeout).not.toHaveAttribute("aria-invalid");
	await expect(page.getByText("处字段错误")).toHaveCount(0);

	await timeout.blur();
	await expect(error).toBeVisible();
	await expect(timeout).toHaveAttribute("aria-invalid", "true");
	await expect(timeout).toHaveAccessibleDescription("需要整数");
	await expect(page.getByRole("button", { name: "1 处字段错误" })).toBeVisible();

	// 失焦之后每次输入都立即校验：改对了错误立刻消失，再写错立刻出现。
	await timeout.focus();
	await page.keyboard.press("Backspace");
	await expect(error).toHaveCount(0);
	await expect(timeout).not.toHaveAttribute("aria-invalid");
	await page.keyboard.type("5");
	await expect(error).toBeVisible();
	await expect(timeout).toHaveAccessibleDescription("需要整数");
});

test("Ctrl S 被字段错误拦下：错误亮出来，焦点直接到出错的字段，换了节点、页签也一样", async ({
	page,
	controlPlane,
}) => {
	const panel = await openUpload(page, controlPlane);
	const timeout = panel.getByRole("textbox", {
		name: "输入 request_timeout_ms_for_upload_retries",
	});

	// 还没显示的错误：焦点在输入框里按 Ctrl S，错误显示出来，焦点留在这个输入框。
	await timeout.click();
	await page.keyboard.type("1.5");
	await expect(page.getByText("处字段错误")).toHaveCount(0);
	await page.keyboard.press("Control+s");
	await expect(panel.getByText("需要整数")).toBeVisible();
	await expect(timeout).toBeFocused();
	await expect(page.getByRole("button", { name: "1 处字段错误" })).toBeVisible();

	// 执行页的超时也出错之后，走到别的节点；Ctrl S 回到出错的节点，最先出错的字段拿到焦点。
	await panel.getByRole("tab", { name: "执行" }).click();
	await panel.getByLabel("超时", { exact: true }).fill("0");
	await nodeCard(page, "entry").click();
	await expect(panel.getByRole("heading", { name: "入口" })).toBeVisible();
	await page.keyboard.press("Control+s");
	await expect(nodeCard(page, "upload")).toHaveAttribute("aria-pressed", "true");
	await expect(panel.getByRole("tab", { name: /参数/ })).toHaveAttribute("aria-selected", "true");
	await expect(timeout).toBeFocused();

	// 只剩执行页的错误时，检查器切到「执行」页并聚焦那个字段。
	await timeout.fill("5");
	await nodeCard(page, "entry").click();
	await page.keyboard.press("Control+s");
	await expect(panel.getByRole("tab", { name: "执行" })).toHaveAttribute("aria-selected", "true");
	await expect(panel.getByLabel("超时", { exact: true })).toBeFocused();
	await expect(panel.getByText("需要正整数")).toBeVisible();
});

test("开关旁边的文字也是开关的一部分：点文字就能切换", async ({ page, controlPlane }) => {
	const panel = await openUpload(page, controlPlane);

	await panel.getByRole("tab", { name: "执行" }).click();
	const always = panel.getByRole("switch", { name: "always" });
	await expect(always).not.toBeChecked();
	await panel.getByText("前面失败或运行被取消时仍执行").click();
	await expect(always).toBeChecked();
	await panel.getByText("always", { exact: true }).click();
	await expect(always).not.toBeChecked();

	await nodeCard(page, "entry").click();
	const required = panel.getByRole("switch", { name: "必填" });
	const secret = panel.getByRole("switch", { name: "secret" });
	await panel.getByText("必填", { exact: true }).click();
	await expect(required).toBeChecked();
	await expect(secret).not.toBeChecked();
	await panel.getByText("secret", { exact: true }).click();
	await expect(secret).toBeChecked();
});

test("检查器的标题最多两行、不截成一行；工具条里的场景名太长时截断并在悬停时给出全文；小节标题用 caption 档 500 字重、不靠 600 加重", async ({
	page,
	controlPlane,
}) => {
	const nodeTitle = "上传发布包到制品库并校验签名与摘要之后再通知下游系统开始灰度发布的节点";
	const scenarioName =
		"每日凌晨定时执行的跨机房制品同步与校验任务（含灰度发布与回滚演练的完整流程）";
	await publishPackage(controlPlane, { nodes: [{ ...uploadNodes[0], title: nodeTitle }] });
	const id = await createScenario(controlPlane, scenarioName, uploadDocument);
	await openEditor(page, id, "upload");
	await nodeCard(page, "upload").click();

	const panel = inspector(page);
	const title = panel.getByRole("heading", { level: 2 });
	await expect(title).toHaveText(nodeTitle);
	const { height, lineHeight, overflowing } = await title.evaluate((el) => ({
		height: el.getBoundingClientRect().height,
		lineHeight: Number.parseFloat(getComputedStyle(el).lineHeight),
		overflowing: el.scrollWidth > el.clientWidth,
	}));
	expect(height).toBeGreaterThan(lineHeight * 1.5);
	expect(height).toBeLessThanOrEqual(lineHeight * 2 + 1);
	expect(overflowing).toBe(false);
	await expect(panel.getByRole("heading", { level: 3 }).first()).toHaveCSS("font-weight", "500");

	const name = page.getByRole("heading", { level: 1 }).locator('[data-slot="truncate"]');
	await expect(name).toHaveAttribute("data-truncated", "true");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(scenarioName);
	await name.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(scenarioName);
});

// 节点类型声明的默认超时（#476）：检查器的执行页写出生效的超时和它从哪来。
test("执行页的超时：写出生效的值和它从哪来（节点类型声明、平台默认、这个节点上设置的）", async ({
	page,
	controlPlane,
}) => {
	const nodes = [
		{ ...uploadNodes[0], name: "keep", title: "保持", timeout: 43_200 },
		{ ...uploadNodes[0], name: "ping", title: "探活" },
	];
	await publishPackage(controlPlane, { nodes });
	const document = {
		...uploadDocument,
		nodes: [
			uploadDocument.nodes[0],
			{ ...uploadDocument.nodes[1], id: "keep", node: "keep" },
			{ ...uploadDocument.nodes[1], id: "ping", node: "ping", position: { x: 600, y: 0 } },
		],
		edges: [
			{ from: "entry", to: "keep", kind: "chain" },
			{ from: "keep", to: "ping", kind: "chain" },
		],
	};
	const id = await createScenario(controlPlane, "保持十二小时", document);
	await openEditor(page, id, "keep");
	const panel = inspector(page);
	const timeout = panel.getByLabel("超时", { exact: true });

	// 节点类型声明了：没填时占位是它声明的值，说明里写来源。
	await nodeCard(page, "keep").click();
	await panel.getByRole("tab", { name: "执行" }).click();
	await expect(timeout).toHaveAttribute("placeholder", "43200（节点类型声明，秒）");
	await expect(panel).toContainText("生效 43200 秒：节点类型声明");

	// 这个节点上填了：说明里写盖过了节点类型声明的哪个值。
	await timeout.fill("120");
	await expect(panel).toContainText("生效 120 秒：节点上设置，盖过节点类型声明的 43200 秒");

	// 超过上限（派发给 Agent 的超时是 uint32）：字段报错，不能保存。
	await timeout.fill("5000000000");
	await timeout.blur();
	await expect(panel.getByText("不能超过 4294967295（秒）")).toBeVisible();
	await timeout.fill("120");
	await expect(panel.getByText("不能超过 4294967295（秒）")).toHaveCount(0);

	// 没声明的节点类型：平台默认。
	await nodeCard(page, "ping").click();
	await panel.getByRole("tab", { name: "执行" }).click();
	await expect(timeout).toHaveAttribute("placeholder", "3600（平台默认，秒）");
	await expect(panel).toContainText("生效 3600 秒：平台默认");
});

// 排队超时有上限（#559）：排队截止时间要是有效的时间。输入超过上限时字段报错；版本里已经存下来的超限值
// （升级前保存的）在字段下面显示同一句警告。
test("执行页的排队超时：超过上限字段报错；库里已有的超限值在字段下面显示同一句话", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { nodes: uploadNodes });
	const id = await createScenario(controlPlane, "排队超时上限", uploadDocument);
	await openEditor(page, id, "upload");
	await nodeCard(page, "upload").click();
	const panel = inspector(page);
	await panel.getByRole("tab", { name: "执行" }).click();
	const queueTimeout = panel.getByLabel("排队超时", { exact: true });

	// 超过上限：字段报错（和超时同一个上限），改回合格的值错误消失。
	await queueTimeout.fill("9000000000000");
	await queueTimeout.blur();
	await expect(panel.getByText("不能超过 4294967295（秒）")).toBeVisible();
	await expect(queueTimeout).toHaveAttribute("aria-invalid", "true");
	await queueTimeout.fill("4294967295");
	await expect(panel.getByText("不能超过 4294967295（秒）")).toHaveCount(0);
	await queueTimeout.fill("120");
	await expect(queueTimeout).not.toHaveAttribute("aria-invalid");

	// 库里已经存着超限的值（升级前保存的）：字段下面是和保存、预检同一句话的警告。
	const stored = await createScenario(controlPlane, "已存的超限排队超时", uploadDocument);
	await storeOverLimit(controlPlane, stored, "upload", "queue_timeout", 9_000_000_000_000);
	await openEditor(page, stored, "upload");
	await nodeCard(page, "upload").click();
	await panel.getByRole("tab", { name: "执行" }).click();
	await expect(queueTimeout).toHaveValue("9000000000000");
	await expect(queueTimeout).toHaveAttribute("aria-invalid", "true");
	const executionPanel = panel.getByRole("tabpanel", { name: "执行" });
	const errorId = (await queueTimeout.getAttribute("aria-describedby"))?.split(" ")[0];
	expect(errorId).toBeTruthy();
	await expect(executionPanel.locator(`#${errorId}`)).toHaveText(
		"节点 upload：queue_timeout 必须是 1 到 4294967295 之间的正整数（秒），实际是 9000000000000",
	);
});
