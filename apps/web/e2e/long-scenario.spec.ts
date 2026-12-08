import { dock, inspector, nodeCard } from "./editor-support";
import { expect, test } from "./fixtures";
import { createScenario, publishPackage } from "./support";

// 很长的场景也能打开：画布和警告都正常显示。

/** 链上的节点数。 */
const LENGTH = 7000;

function longScenario(length: number) {
	const nodes: Record<string, unknown>[] = [{ id: "entry", kind: "entry" }];
	const edges: Record<string, unknown>[] = [];
	let previous = "entry";
	for (let i = 0; i < length; i++) {
		const id = `n${i.toString(36)}`;
		const last = i === length - 1;
		nodes.push({
			id,
			kind: "package",
			package: "long-chain",
			node: "step",
			// 最后一个节点引用了不存在的节点：整份文档只有这一条警告。
			...(last ? { inputs: { text: "${{ nodes.ghost.outputs.text }}" } } : {}),
		});
		edges.push({ from: previous, to: id, kind: "chain" });
		previous = id;
	}
	return { default_agent: "agent-a", nodes, edges, packages: { "long-chain": "1.0.0" } };
}

test("很长的场景能打开：画布显示节点，校验面板列出这份文档唯一的警告", async ({
	page,
	controlPlane,
}) => {
	test.setTimeout(180_000);
	await publishPackage(controlPlane, {
		name: "long-chain",
		version: "1.0.0",
		nodes: [
			{
				name: "step",
				title: "步骤",
				entry: "long_chain.nodes:step",
				inputs: { type: "object", properties: { text: { type: "string" } } },
				outputs: { type: "object", properties: { text: {} } },
			},
		],
	});
	const id = await createScenario(controlPlane, "很长的场景", longScenario(LENGTH));

	await page.goto(`/orchestrations/${id}`);
	await expect(dock(page)).toBeVisible({ timeout: 120_000 });
	await expect(nodeCard(page, "entry")).toBeVisible();

	await page.getByRole("button", { name: "1 条警告" }).click();
	await expect(inspector(page).getByRole("listitem")).toHaveCount(1);
	await expect(inspector(page)).toContainText("ghost");
});
