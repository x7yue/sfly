import { headOf, inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";

// 入口参数叫 constructor、toString（#917 第三部分）：触发表单按参数名记字段的状态，名字是原型上的名字时也照常填写、校验、触发。

const scenario = {
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "constructor", type: "string", required: true },
				{ name: "toString", type: "string", default: "t" },
			],
		},
		{
			id: "ping",
			kind: "package",
			package: "demo-checks",
			node: "ping",
			inputs: { host: "${{ params.constructor }}" },
		},
	],
	edges: [{ from: "entry", to: "ping", kind: "chain" }],
	packages: { "demo-checks": "1.2.0" },
};

test("入口参数叫 constructor、toString：触发表单照常显示、校验必填，填了就能触发，节点拿到填的值（#917）", async ({
	page,
	controlPlane,
	connectAgent,
}) => {
	const agent = await connectAgent({ name: "agent-a" });
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "原型参数名", scenario);

	await page.goto("/orchestrations");
	await page
		.getByRole("article", { name: "原型参数名" })
		.getByRole("button", { name: "运行" })
		.click();
	const drawer = page.getByRole("dialog", { name: "运行 · 原型参数名" });
	const ctor = drawer.getByLabel("constructor");
	await expect(ctor).toHaveValue("");
	await expect(drawer.getByLabel("toString")).toHaveValue("t");

	// 必填的 constructor 留空：不能触发，错误挂在字段上。
	await drawer.getByRole("button", { name: "触发运行" }).click();
	await expect(ctor).toHaveAttribute("aria-invalid", "true");
	await expect(ctor).toHaveAccessibleDescription("必填");

	await ctor.fill("10.0.0.9");
	await drawer.getByRole("button", { name: "触发运行" }).click();
	const task = await agent.nextAssign();
	expect(task.inputs).toEqual({ host: "10.0.0.9" });
});

test("子流程参数叫 constructor、toString：没映射的输入框是空的，填了能保存成异步任务节点自己的映射（#917）", async ({
	page,
	controlPlane,
}) => {
	const id = await createScenario(controlPlane, "子流程参数名", {
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry", params: [], position: { x: 0, y: 0 } },
			{ id: "dispatch", kind: "async", params: {}, position: { x: 300, y: 0 } },
			{
				id: "sub",
				kind: "subflow_entry",
				name: "sub",
				position: { x: 0, y: 300 },
				params: [
					{ name: "constructor", type: "string" },
					{ name: "toString", type: "string" },
				],
			},
		],
		edges: [
			{ from: "entry", to: "dispatch", kind: "chain" },
			{ from: "dispatch", to: "sub", kind: "dispatch" },
		],
	});
	await openEditor(page, id, "dispatch");
	await nodeCard(page, "dispatch").click();
	const panel = inspector(page);
	const ctor = panel.getByRole("combobox", { name: "子流程参数 constructor" });
	const str = panel.getByRole("combobox", { name: "子流程参数 toString" });
	// 没映射：输入框里只有占位提示（参数的类型）。
	await expect(ctor).toHaveText("string");
	await expect(str).toHaveText("string");
	await expect(panel).not.toContainText("[native code]");

	await ctor.click();
	await page.keyboard.type("c1");
	await str.click();
	await page.keyboard.type("t1");
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	expect(
		(await headOf(controlPlane, id)).document.nodes.find((n) => n.id === "dispatch")?.params,
	).toEqual({
		constructor: "c1",
		toString: "t1",
	});
});
