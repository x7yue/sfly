import type { Page } from "@playwright/test";
import {
	addMenu,
	createEditorScenario,
	dock,
	edge,
	headOf,
	nodeCard,
	openEditor,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box, overlap } from "./support";

// 新建子流程一步完成（#187）：添加异步任务节点时勾选「同时新建子流程」，一次得到异步任务节点、子流程入口节点和调度连线；
// 名称的检查与新建子流程入口一致，整个操作是一步撤销。从调度端口拖线到空白处不再新建子流程（#816，见 add-node-entries.spec.ts）。

const region = (page: Page, name: string) => page.getByRole("region", { name: `子流程 ${name}` });
const asyncForm = (page: Page) => addMenu(page).getByRole("form", { name: "添加异步任务" });
const withSubflow = (page: Page) =>
	asyncForm(page).getByRole("checkbox", { name: "同时新建子流程" });
const subflowName = (page: Page) => addMenu(page).getByRole("textbox", { name: "子流程名称" });
test("添加异步任务时勾选「同时新建子流程」：名称为空或重名时不新建；得到两个节点和调度连线，没选中节点时异步任务接在主链的链尾；一步撤销", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	await dock(page).getByRole("button", { name: "添加节点" }).click();
	await addMenu(page)
		.getByRole("option", { name: /异步任务/ })
		.click();
	await expect(withSubflow(page)).toBeFocused();
	await expect(withSubflow(page)).not.toBeChecked();
	await expect(asyncForm(page).getByText("新节点接在 ping 之后")).toBeVisible();
	await expect(subflowName(page)).toHaveCount(0);

	// 勾选后填写名称：规则与新建子流程入口相同。
	await page.keyboard.press("Space");
	await expect(withSubflow(page)).toBeChecked();
	await expect(subflowName(page)).toBeFocused();
	const add = asyncForm(page).getByRole("button", { name: "添加" });
	await add.click();
	await expect(asyncForm(page)).toContainText("请填写子流程名称");
	await expect(nodeCard(page, "async_1")).toHaveCount(0);
	await subflowName(page).fill("sub_entry");
	await expect(asyncForm(page)).toContainText("子流程入口节点 sub_entry 已使用名称「sub_entry」");
	await subflowName(page).press("Enter");
	await expect(nodeCard(page, "async_1")).toHaveCount(0);

	await subflowName(page).fill("压测监控");
	await subflowName(page).press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "async_1")).toBeFocused();
	await expect(nodeCard(page, "async_1")).toHaveAttribute("aria-pressed", "true");
	await expect(nodeCard(page, "subflow_1")).toBeVisible();
	await expect(edge(page, "dispatch:async_1->subflow_1")).toHaveCount(1);
	// 没选中节点：异步任务节点接在主链的链尾 ping 之后。
	await expect(edge(page, "chain:ping->async_1")).toHaveCount(1);
	// 只有一个节点的子流程区域很窄：标题栏只写名字，不写由谁触发（谁触发看调度连线）。
	await expect(region(page, "压测监控")).toContainText("压测监控");
	await expect(region(page, "压测监控")).not.toContainText("触发");

	// 子流程入口在异步任务节点下方，不压住任何节点。
	const asyncBox = await box(nodeCard(page, "async_1"));
	const subBox = await box(nodeCard(page, "subflow_1"));
	expect(subBox.y).toBeGreaterThan(asyncBox.y + asyncBox.height);
	for (const other of ["entry", "fetch", "dispatch", "ping", "sub_entry", "sub_ping", "async_1"]) {
		expect(overlap(subBox, await box(nodeCard(page, other))), other).toBe(false);
	}

	// 一步撤销：两个节点和调度连线一起回去；重做一起回来。
	await page.keyboard.press("Control+z");
	await expect(nodeCard(page, "async_1")).toHaveCount(0);
	await expect(nodeCard(page, "subflow_1")).toHaveCount(0);
	await expect(edge(page, "dispatch:async_1->subflow_1")).toHaveCount(0);
	await expect(dock(page).getByRole("button", { name: "撤销" })).toBeDisabled();
	await page.keyboard.press("Control+Shift+z");
	await expect(nodeCard(page, "async_1")).toBeVisible();
	await expect(nodeCard(page, "subflow_1")).toBeVisible();
	await expect(edge(page, "dispatch:async_1->subflow_1")).toHaveCount(1);

	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const saved = (await headOf(controlPlane, id)) as unknown as {
		document: {
			nodes: { id: string; kind: string; name?: string }[];
			edges: { from: string; to: string; kind: string }[];
		};
	};
	expect(saved.document.nodes.find((n) => n.id === "subflow_1")).toMatchObject({
		kind: "subflow_entry",
		name: "压测监控",
	});
	expect(saved.document.edges).toContainEqual({
		from: "async_1",
		to: "subflow_1",
		kind: "dispatch",
	});
	expect(saved.document.edges.filter((e) => e.to === "async_1")).toEqual([
		{ from: "ping", to: "async_1", kind: "chain" },
	]);
});

test("选中节点时异步任务节点接在它之后，子流程照样连好；不勾选时只添加异步任务节点", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	// 选中链尾节点按 /：接在 ping 之后。
	await nodeCard(page, "ping").click();
	await page.keyboard.press("/");
	await page.keyboard.type("异步");
	await page.keyboard.press("Enter");
	await expect(asyncForm(page).getByText("新节点接在 ping 之后")).toBeVisible();
	await withSubflow(page).check();
	await subflowName(page).fill("夜间对账");
	await asyncForm(page).getByRole("button", { name: "添加" }).click();
	await expect(edge(page, "chain:ping->async_1")).toHaveCount(1);
	await expect(edge(page, "dispatch:async_1->subflow_1")).toHaveCount(1);
	await expect(region(page, "夜间对账")).toBeVisible();
	await page.keyboard.press("Control+z");
	await expect(nodeCard(page, "async_1")).toHaveCount(0);
	await expect(nodeCard(page, "subflow_1")).toHaveCount(0);
	await expect(edge(page, "chain:ping->async_1")).toHaveCount(0);

	// 不勾选：回车直接添加，只有异步任务节点和链上的连线。
	await nodeCard(page, "ping").click();
	await page.keyboard.press("/");
	await page.keyboard.type("异步");
	await page.keyboard.press("Enter");
	await expect(withSubflow(page)).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(edge(page, "chain:ping->async_1")).toHaveCount(1);
	await expect(nodeCard(page, "subflow_1")).toHaveCount(0);
	await expect(page.locator('[data-edge^="dispatch:async_1"]')).toHaveCount(0);

	// 刚添加过异步任务，它同时出现在「最近使用」里：这里点「内置」分组里的那一项。
	const builtinAsync = addMenu(page)
		.getByRole("group", { name: "内置" })
		.getByRole("option", { name: /异步任务/ });
	// 「返回」回到节点列表。
	await page.keyboard.press("/");
	await builtinAsync.click();
	await asyncForm(page).getByRole("button", { name: "返回" }).click();
	await expect(addMenu(page).getByRole("combobox", { name: "搜索节点类型" })).toBeFocused();
	// 在表单里按 Esc 关闭：焦点回到打开菜单前的节点。
	await builtinAsync.click();
	await expect(withSubflow(page)).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(addMenu(page)).toHaveCount(0);
	await expect(nodeCard(page, "async_1")).toBeFocused();
});
