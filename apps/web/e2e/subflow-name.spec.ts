import type { Page } from "@playwright/test";
import { actAs } from "../../server/test/support/credentials.js";
import {
	addMenu,
	createEditorScenario,
	dock,
	editorDocument,
	headOf,
	inspector,
	nodeCard,
	openEditor,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";
import { showCanvases } from "./versions-support";

// 子流程名称（#84，docs/SEMANTICS.md §1.1）：新建子流程入口时填写，检查器里修改，名称为空或重复时警告。

const region = (page: Page, name: string) => page.getByRole("region", { name: `子流程 ${name}` });

test("新建子流程入口时必须填写不重复的名称；子流程区域标题显示名称", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await expect(region(page, "sub_entry")).toBeVisible();

	await dock(page).getByRole("button", { name: "添加节点" }).click();
	await addMenu(page)
		.getByRole("option", { name: /子流程入口/ })
		.click();
	const name = addMenu(page).getByRole("textbox", { name: "子流程名称" });
	await expect(name).toBeFocused();
	const create = addMenu(page).getByRole("button", { name: "新建子流程" });

	await create.click();
	await expect(addMenu(page)).toContainText("请填写子流程名称");
	await expect(nodeCard(page, "subflow_1")).toHaveCount(0);

	await name.fill("sub_entry");
	await expect(addMenu(page)).toContainText("子流程入口节点 sub_entry 已使用名称「sub_entry」");
	await name.press("Enter");
	await expect(nodeCard(page, "subflow_1")).toHaveCount(0);

	await name.fill("压测监控");
	await name.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "subflow_1")).toBeVisible();
	await expect(nodeCard(page, "subflow_1")).toHaveAttribute("aria-pressed", "true");
	// 子流程入口不接在链上（#816：没选中节点时别的节点接在主链的链尾，它不接）。
	await expect(page.locator('[data-edge*="subflow_1"]')).toHaveCount(0);
	await expect(region(page, "压测监控")).toContainText("压测监控");
	await expect(inspector(page).getByRole("textbox", { name: "子流程名称" })).toHaveValue(
		"压测监控",
	);
	await expect(inspector(page).getByRole("heading", { name: "压测监控" })).toBeVisible();
});

test("检查器修改子流程名称：区域标题跟着变；名称为空或重复时警告，保存后随版本保存", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();

	await nodeCard(page, "sub_entry").click();
	const field = inspector(page).getByRole("textbox", { name: "子流程名称" });
	await expect(field).toHaveValue("sub_entry");
	await field.fill("夜间对账");
	await expect(region(page, "夜间对账")).toBeVisible();
	await expect(region(page, "sub_entry")).toHaveCount(0);

	await field.fill("");
	await expect(inspector(page)).toContainText("子流程入口节点 sub_entry 没有填写名称");
	await expect(page.getByRole("button", { name: "1 条警告" })).toBeVisible();
	await expect(nodeCard(page, "sub_entry")).toContainText("1 警告");

	await field.fill("夜间对账");
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const head = await headOf(controlPlane, id);
	expect(head.document.nodes.find((n) => n.id === "sub_entry")).toMatchObject({
		name: "夜间对账",
	});
});

test("两个子流程重名时，两个子流程入口上都有警告", async ({ page, controlPlane }) => {
	await publishPackage(controlPlane);
	const ping = (id: string, x: number, y: number) => ({
		id,
		kind: "package",
		package: "demo-checks",
		node: "ping",
		position: { x, y },
		inputs: { host: "h" },
	});
	const id = await createScenario(controlPlane, "重名", {
		default_agent: "agent-linux",
		nodes: [
			{ id: "entry", kind: "entry", position: { x: 0, y: 0 }, params: [] },
			{ id: "spawn1", kind: "async", position: { x: 300, y: 0 }, params: {} },
			{ id: "spawn2", kind: "async", position: { x: 600, y: 0 }, params: {} },
			{ id: "sub_a", kind: "subflow_entry", name: "监控", position: { x: 534, y: 204 } },
			ping("ping_a", 834, 204),
			{ id: "sub_b", kind: "subflow_entry", name: "监控", position: { x: 834, y: 368 } },
			ping("ping_b", 1134, 368),
		],
		edges: [
			{ from: "entry", to: "spawn1", kind: "chain" },
			{ from: "spawn1", to: "spawn2", kind: "chain" },
			{ from: "spawn1", to: "sub_a", kind: "dispatch" },
			{ from: "spawn2", to: "sub_b", kind: "dispatch" },
			{ from: "sub_a", to: "ping_a", kind: "chain" },
			{ from: "sub_b", to: "ping_b", kind: "chain" },
		],
		packages: { "demo-checks": "1.2.0" },
	});
	await page.goto(`/orchestrations/${id}`);
	await expect(nodeCard(page, "ping_b")).toBeVisible();
	await expect(page.getByRole("button", { name: "2 条警告" })).toBeVisible();
	await expect(region(page, "监控")).toHaveCount(2);
	await expect(nodeCard(page, "sub_a")).toContainText("1 警告");
	await nodeCard(page, "sub_b").click();
	await expect(inspector(page)).toContainText(
		"子流程名称「监控」重复（子流程入口节点 sub_a、sub_b）",
	);

	await inspector(page).getByRole("textbox", { name: "子流程名称" }).fill("压测");
	await expect(page.getByRole("button", { name: "校验通过" })).toBeVisible();
});

test("版本对比显示子流程名称的变化", async ({ page, controlPlane }) => {
	const id = await createEditorScenario(controlPlane);
	const res = await controlPlane.fetch(`/orchestrations/${id}/versions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...actAs("bob") },
		body: JSON.stringify({
			base_version: 1,
			document: {
				...editorDocument,
				nodes: editorDocument.nodes.map((n) =>
					n.id === "sub_entry" ? { ...n, name: "夜间对账" } : n,
				),
			},
		}),
	});
	expect(res.status).toBe(201);
	await page.goto(`/orchestrations/${id}/versions`);
	const diff = page.getByRole("region", { name: "差异" });
	const row = diff
		.getByRole("list", { name: "字段差异" })
		.getByRole("listitem")
		.filter({ has: page.getByText("夜间对账（sub_entry） · 子流程名称", { exact: true }) });
	// 改动的节点写修改后的名称和节点 ID（#341）；旧值、新值分别在旧值框、新值框里。
	await expect(row.locator("del")).toHaveText("sub_entry");
	await expect(row.locator("ins")).toHaveText("夜间对账");
	await showCanvases(page);
	await expect(
		page
			.getByRole("region", { name: "版本 1（只读）" })
			.getByRole("region", { name: "子流程 sub_entry" }),
	).toBeVisible();
	await expect(
		page
			.getByRole("region", { name: "版本 2（只读）" })
			.getByRole("region", { name: "子流程 夜间对账" }),
	).toBeVisible();
});
