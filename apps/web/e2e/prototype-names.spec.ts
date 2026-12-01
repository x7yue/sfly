import { inspector, nodeCard, openEditor } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";

// 名字是 JavaScript 里原型上的名字（#917）：包名 constructor 没锁定版本、输入名 constructor / toString 没填时，
// 检查器只认自有的键，不把原型上的 `Object` 函数、`toString` 函数当成锁定的版本或填了的值。

const probe = (inputs: Record<string, unknown>) => ({
	name: "probe",
	title: "探针",
	entry: "proto_names.probe:run",
	inputs: { type: "object", properties: inputs },
	outputs: { type: "object", properties: {} },
});

const scenario = (pkg: string, packages: Record<string, string>) => ({
	default_agent: "agent-linux",
	nodes: [
		{ id: "entry", kind: "entry", position: { x: 0, y: 0 } },
		{
			id: "probe",
			kind: "package",
			package: pkg,
			node: "probe",
			position: { x: 300, y: 0 },
		},
	],
	edges: [{ from: "entry", to: "probe", kind: "chain" }],
	packages,
});

test("包名叫 constructor、没锁定版本：节点和场景设置里都写「未锁定」，按钮是「锁定到」（#917）", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { name: "constructor", version: "1.0.0", nodes: [probe({})] });
	const id = await createScenario(controlPlane, "包名 constructor", scenario("constructor", {}));
	await openEditor(page, id, "probe");

	// 场景设置（没有选中节点）：节点包版本。
	const settings = inspector(page);
	const docVersion = settings.getByRole("combobox", { name: "constructor 的版本" });
	await expect(docVersion).toHaveValue("");
	await expect(docVersion.locator("option:checked")).toHaveText("未锁定");
	await expect(settings.getByRole("button", { name: "锁定到 1.0.0" })).toBeVisible();

	// 节点：标题区的类型行写「@未锁定」，说明页的版本也是「未锁定」。
	await nodeCard(page, "probe").click();
	const panel = inspector(page);
	await expect(panel).toContainText("@未锁定");
	await panel.getByRole("tab", { name: /^说明/ }).click();
	const nodeVersion = panel.getByRole("combobox", { name: "constructor 的版本" });
	await expect(nodeVersion).toHaveValue("");
	await expect(nodeVersion.locator("option:checked")).toHaveText("未锁定");
});

test("输入名叫 constructor、toString，没填：输入框是空的，不显示原型上的函数（#917）", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, {
		name: "proto-inputs",
		version: "1.0.0",
		nodes: [probe({ constructor: { type: "integer" }, toString: { type: "integer" } })],
	});
	const id = await createScenario(
		controlPlane,
		"输入名",
		scenario("proto-inputs", { "proto-inputs": "1.0.0" }),
	);
	await openEditor(page, id, "probe");
	await nodeCard(page, "probe").click();
	const panel = inspector(page);
	for (const name of ["constructor", "toString"]) {
		const input = panel.getByRole("textbox", { name: `输入 ${name}` });
		await expect(input).toBeVisible();
		await expect(input).toHaveValue("");
	}
	await expect(panel).not.toContainText("[native code]");
});
