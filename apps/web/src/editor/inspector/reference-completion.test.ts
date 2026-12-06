import { type PackageCatalog, packageKey } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	completionGroups,
	initialActive,
	inlineTrigger,
	moveActive,
	referenceChoices,
	referenceRanges,
	wholeReference,
} from "./reference-completion";

/** 主链 entry → fetch（http_check）→ stop（停止子流程）→ ping；ping 可以引用入口参数与前面节点的输出。 */
const doc: StoredOrchestrationDocument = {
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "url", type: "string", required: true, secret: false },
				{ name: "token", type: "string", required: false, secret: true },
			],
		},
		{
			id: "fetch",
			kind: "package",
			package: "demo",
			node: "http_check",
			inputs: {},
			always: false,
		},
		{ id: "stop", kind: "stop_subflow", always: false },
		{ id: "ping", kind: "package", package: "demo", node: "ping", inputs: {}, always: false },
	],
	edges: [
		{ from: "entry", to: "fetch", kind: "chain" },
		{ from: "fetch", to: "stop", kind: "chain" },
		{ from: "stop", to: "ping", kind: "chain" },
	],
	packages: { demo: "1.0.0" },
	annotations: [],
} as StoredOrchestrationDocument;

const io = (outputs: Record<string, { type: string }>) => ({
	type: "object" as const,
	properties: outputs,
});
const catalog: PackageCatalog = new Map([
	[
		packageKey("demo", "1.0.0"),
		[
			{
				name: "http_check",
				inputs: io({}),
				outputs: io({ status: { type: "integer" }, body: { type: "string" } }),
			},
			{ name: "ping", inputs: io({}), outputs: io({}) },
		],
	],
]) as PackageCatalog;

describe("引用补全", () => {
	const choices = referenceChoices(doc, "ping", catalog);

	it("列出本链的入口参数、运行状态与前序节点的输出，带上类型与来源（secret 参数标出）", () => {
		expect(choices.map((c) => [c.expression, c.kind, c.detail])).toEqual([
			["params.url", "param", "string"],
			["params.token", "param", "string · secret"],
			["run.state", "run_state", "object · 这次运行"],
			["nodes.fetch.outputs.status", "output", "integer · fetch"],
			["nodes.fetch.outputs.body", "output", "string · fetch"],
			["nodes.stop.outputs.status", "output", "stop"],
		]);
		expect(choices[0]?.text).toBe("${{ params.url }}");
		// 链上第一个节点只能引用入口参数（和运行状态）。
		expect(referenceChoices(doc, "fetch", catalog).map((c) => c.kind)).toEqual([
			"param",
			"param",
			"run_state",
		]);
	});

	it("运行状态一项写明是什么、只能整值引用；写进输入的是 ${{ run.state }}", () => {
		const state = choices.find((c) => c.kind === "run_state");
		expect(state?.text).toBe("${{ run.state }}");
		expect(state?.description).toContain("这次运行此刻的状态");
		expect(state?.description).toContain("只能整值引用");
		// 入口参数没有说明；输出的说明来自节点包，没写就没有。
		expect(choices.find((c) => c.kind === "param")?.description).toBeUndefined();
	});

	it("只有包节点能引用运行状态：停止子流程等内置节点的补全里没有它", () => {
		const builtin: StoredOrchestrationDocument = {
			...doc,
			nodes: [...doc.nodes, { id: "later", kind: "stop_subflow", always: false }],
			edges: [...doc.edges, { from: "ping", to: "later", kind: "chain" }],
		} as StoredOrchestrationDocument;
		expect(referenceChoices(builtin, "later", catalog).map((c) => c.kind)).not.toContain(
			"run_state",
		);
	});

	it("前序节点有显示名称时，来源写成「显示名称（节点 ID）」；引用本身仍以节点 ID 为键", () => {
		const named: StoredOrchestrationDocument = {
			...doc,
			nodes: doc.nodes.map((n) =>
				n.id === "fetch" || n.id === "stop" ? { ...n, display_name: "探测站点" } : n,
			),
		};
		expect(referenceChoices(named, "ping", catalog).map((c) => [c.expression, c.detail])).toEqual([
			["params.url", "string"],
			["params.token", "string · secret"],
			["run.state", "object · 这次运行"],
			["nodes.fetch.outputs.status", "integer · 探测站点（fetch）"],
			["nodes.fetch.outputs.body", "string · 探测站点（fetch）"],
			["nodes.stop.outputs.status", "探测站点（stop）"],
		]);
		expect(referenceChoices(named, "ping", catalog)[3]?.text).toBe(
			"${{ nodes.fetch.outputs.status }}",
		);
	});

	it("按「入口参数」「运行状态」「前序节点」分组，按表达式子串过滤（不区分大小写）", () => {
		const all = completionGroups(choices, "");
		expect(all.groups.map((g) => [g.title, g.choices.length])).toEqual([
			["入口参数", 2],
			["运行状态", 1],
			["前序节点", 3],
		]);
		expect(all.ordered.map((c) => c.expression)[0]).toBe("params.url");

		// 输入 run 能匹配到运行状态；STAT 同时匹配运行状态（run.state）和输出 status。
		expect(
			completionGroups(choices, "run").groups.map((g) => g.choices.map((c) => c.expression)),
		).toEqual([[], ["run.state"], []]);
		expect(
			completionGroups(choices, "STAT").groups.map((g) => g.choices.map((c) => c.expression)),
		).toEqual([[], ["run.state"], ["nodes.fetch.outputs.status", "nodes.stop.outputs.status"]]);
		expect(completionGroups(choices, "nope").ordered).toEqual([]);
	});

	it("键盘上下选择的顺序与分组一致：入口参数、运行状态、前序节点", () => {
		expect(completionGroups(choices, "").ordered.map((c) => c.kind)).toEqual([
			"param",
			"param",
			"run_state",
			"output",
			"output",
			"output",
		]);
		// ordered 只含有匹配的项，没有匹配项的组不占位置。
		expect(completionGroups(choices, "stop").ordered.map((c) => c.expression)).toEqual([
			"nodes.stop.outputs.status",
		]);
	});

	it("每个引用补全项都落在某一组里：分组之外没有漏掉的 kind", () => {
		const all = completionGroups(choices, "");
		expect(all.ordered).toHaveLength(choices.length);
		expect(new Set(all.ordered)).toEqual(new Set(choices));
	});

	it("合并后的输入框：输入 $ 就弹出补全，$、${、${{ 后面已经输入的部分是查询", () => {
		expect(inlineTrigger("http://")).toBeNull();
		expect(inlineTrigger("http://$")).toEqual({ start: 7, query: "", braced: false });
		expect(inlineTrigger("http://$par")).toEqual({ start: 7, query: "par", braced: false });
		expect(inlineTrigger("http://${")).toEqual({ start: 7, query: "", braced: true });
		expect(inlineTrigger("http://${{ nodes.f")).toEqual({
			start: 7,
			query: "nodes.f",
			braced: true,
		});
		// 已经闭合的引用后面不弹出；$ 后面隔了空格的文字不算查询。
		expect(inlineTrigger("${{ params.url }} x")).toBeNull();
		expect(inlineTrigger("cost $ per")).toBeNull();
	});

	it("找出文本里每个引用的范围（高亮与整块删除用）", () => {
		expect(referenceRanges("plain $ text ${{ open")).toEqual([]);
		expect(referenceRanges("${{ params.url }}")).toEqual([{ from: 0, to: 17 }]);
		expect(referenceRanges("a ${{params.a}}/${{ nodes.f.outputs.s }}\nb")).toEqual([
			{ from: 2, to: 15 },
			{ from: 16, to: 40 },
		]);
		expect(referenceRanges("${{ a\nb }} ${{ c }}")).toEqual([{ from: 11, to: 19 }]);
		expect(referenceRanges("${{ a\n}}${{b}}")).toEqual([
			{ from: 0, to: 8 },
			{ from: 8, to: 14 },
		]);
	});

	it("输入 $ 触发的补全不预选：按过方向键才有选中项；「插入引用」触发的预选第一项", () => {
		expect(initialActive({ manual: false })).toBe(-1);
		expect(initialActive({ manual: true })).toBe(0);
		// 没有选中项时，向下到第一项，向上到最后一项；之后循环。
		expect(moveActive(-1, 1, 3)).toBe(0);
		expect(moveActive(-1, -1, 3)).toBe(2);
		expect(moveActive(2, 1, 3)).toBe(0);
		expect(moveActive(0, -1, 3)).toBe(2);
		expect(moveActive(1, 1, 3)).toBe(2);
	});

	it("整个值恰好是一个引用时取出表达式（非字符串参数据此显示引用标签）", () => {
		expect(wholeReference("${{ params.url }}")).toBe("params.url");
		expect(wholeReference("${{nodes.fetch.outputs.status}}")).toBe("nodes.fetch.outputs.status");
		expect(wholeReference("x ${{ params.url }}")).toBeUndefined();
		expect(wholeReference("${{ a\n}}")).toBe("a");
		expect(wholeReference("${{ a\nb }}")).toBeUndefined();
		expect(wholeReference(200)).toBeUndefined();
		expect(wholeReference(undefined)).toBeUndefined();
	});
});
