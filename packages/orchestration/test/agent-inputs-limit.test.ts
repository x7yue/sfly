import { OrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	agentInputLimitProblem,
	agentInputs,
	blocksTrigger,
	documentWarnings,
	MAX_AGENT_INPUTS,
	MAX_SAME_WARNINGS,
	type NodeTypeIo,
	type PackageCatalog,
	packageKey,
	referencedAgents,
} from "../src/index.js";

const agent = { type: "string", "x-sfly-type": "agent" };

const typeWith = (count: number, extra: Partial<NodeTypeIo["inputs"]> = {}): NodeTypeIo => ({
	name: "wide",
	inputs: {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, agent])),
		...extra,
	} as NodeTypeIo["inputs"],
	outputs: { type: "object", properties: {} },
});

const valuesFor = (count: number): Record<string, unknown> =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, `agent-${i}`]));

describe("上限的说明", () => {
	it("不超过上限没有说明，超过时指出节点和上限、不带个数", () => {
		expect(agentInputLimitProblem("c", MAX_AGENT_INPUTS)).toBeUndefined();
		expect(agentInputLimitProblem("c", MAX_AGENT_INPUTS + 1)).toBe(
			`节点 c 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`,
		);
	});
});

describe("返回的个数有界", () => {
	it("声明再多，agentInputs 也只返回上限加一个", () => {
		expect(agentInputs(typeWith(5000).inputs)).toHaveLength(MAX_AGENT_INPUTS + 1);
	});

	it("引用再多，referencedAgents 也只返回上限加一项", () => {
		expect(referencedAgents(typeWith(5000).inputs, valuesFor(5000))).toHaveLength(
			MAX_AGENT_INPUTS + 1,
		);
	});

	it("不超限时，按函数参数顺序排，order 里没有的排在后面并保持声明的先后", () => {
		const io = {
			type: "object",
			properties: { c: agent, plain: { type: "string" }, b: agent, a: agent, d: agent },
			order: ["a", "plain", "b"],
		} as NodeTypeIo["inputs"];
		expect(agentInputs(io)).toEqual(["a", "b", "c", "d"]);
		expect(referencedAgents(io, { a: "x", b: "y", c: "z", d: "w" }).map((r) => r.input)).toEqual([
			"a",
			"b",
			"c",
			"d",
		]);
	});

	it("没有 order 时按声明的先后", () => {
		const io = { type: "object", properties: { b: agent, a: agent } } as NodeTypeIo["inputs"];
		expect(agentInputs(io)).toEqual(["b", "a"]);
	});

	it("正好上限个时全部返回", () => {
		expect(agentInputs(typeWith(MAX_AGENT_INPUTS).inputs)).toHaveLength(MAX_AGENT_INPUTS);
		expect(
			referencedAgents(typeWith(MAX_AGENT_INPUTS).inputs, valuesFor(MAX_AGENT_INPUTS)),
		).toHaveLength(MAX_AGENT_INPUTS);
	});
});

describe("保存时的警告", () => {
	const doc = OrchestrationDocument.parse({
		default_agent: "agent-a",
		packages: { demo: "1.0.0" },
		nodes: [
			{ id: "entry", kind: "entry", params: [] },
			{ id: "w", kind: "package", package: "demo", node: "wide", inputs: valuesFor(80) },
		],
		edges: [{ from: "entry", to: "w", kind: "chain" }],
	});
	const warningsFor = (type: NodeTypeIo) =>
		documentWarnings(doc, new Map([[packageKey("demo", "1.0.0"), [type]]]) as PackageCatalog, {
			agents: new Set(["agent-a"]),
		}).filter((w) => w.code.startsWith("agent_"));

	it("超过上限：只有一条警告，指出节点，阻断触发，不逐个检查引用的 Agent", () => {
		const warnings = warningsFor(typeWith(MAX_AGENT_INPUTS + 1));
		expect(warnings).toEqual([
			{
				code: "agent_inputs_too_many",
				message: `节点 w 的「Agent」类型的输入超过上限 ${MAX_AGENT_INPUTS} 个`,
				node_id: "w",
			},
		]);
		expect(blocksTrigger(warnings[0] as Parameters<typeof blocksTrigger>[0])).toBe(true);
	});

	it("正好上限：照常检查引用的 Agent，不报超限", () => {
		const warnings = warningsFor(typeWith(MAX_AGENT_INPUTS));
		expect(warnings.some((w) => w.code === "agent_inputs_too_many")).toBe(false);
		expect(warnings.every((w) => w.code === "agent_input_not_registered")).toBe(true);
		// 同一个节点上同一种警告超过上限时，合并成一条。
		expect(warnings).toHaveLength(MAX_SAME_WARNINGS + 1);
	});
});
