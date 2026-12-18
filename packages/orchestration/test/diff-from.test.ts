import { StoredOrchestrationDocument, withoutRemovedFields } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { type DiffableDocument, diffDocuments, diffFrom } from "../src/index.js";

/**
 * `diffFrom(before)` 把起点文档只整理一次，再和多份文档各比一次（#1383：局部编辑的一次请求里同一个起点要比两次）。
 * 它和 `diffDocuments(before, after)` 的结果必须逐字节相同：下面每组的期望是加 `diffFrom` 之前 `diffDocuments` 的输出原文
 * （变化的顺序、字段的顺序都在里面），两个函数都和它比。
 */

const text = (value: unknown) => JSON.stringify(value);

const entry = (params: unknown[] = []) => ({
	id: "entry",
	kind: "entry",
	params,
	position: { x: 0, y: 0 },
});
const check = (extra: object = {}) => ({
	id: "check",
	kind: "package",
	package: "http",
	node: "check",
	position: { x: 280, y: 0 },
	...extra,
});

interface Case<D = DiffableDocument> {
	name: string;
	/** 两份都能按读取的 schema 解析（走补默认值那条路），还是有一份解析不了（按原样比较）。 */
	parses: boolean;
	before: D;
	after: D;
	golden: string;
}

/** 文档按字面写（节点、注释框上的字段比 `DiffableDocument` 写明的多，草稿里还有本来不该有的）。 */
const written: Case<object>[] = [
	{
		name: "输入和锁定的包：先起点里的键，再新加的键，和键在文档里的先后一致",
		parses: true,
		before: {
			default_agent: "agent-a",
			nodes: [entry(), check({ inputs: { zz: 1, a: 2, m: { deep: [1, 2] }, same: "x" } })],
			edges: [{ from: "entry", to: "check", kind: "chain" }],
			packages: { zeta: "1.0.0", http: "1.0.0", kept: "3.0.0" },
		},
		after: {
			default_agent: "agent-a",
			nodes: [entry(), check({ inputs: { m: { deep: [1, 3] }, q: 6, same: "x", a: 20 } })],
			edges: [{ from: "entry", to: "check", kind: "chain" }],
			packages: { kept: "3.0.0", http: "2.0.0", alpha: "0.1.0" },
		},
		golden:
			'{"settings":[{"path":"packages.zeta","kind":"package_version","key":"zeta","before":"1.0.0"},{"path":"packages.http","kind":"package_version","key":"http","before":"1.0.0","after":"2.0.0"},{"path":"packages.alpha","kind":"package_version","key":"alpha","after":"0.1.0"}],"nodes":{"added":[],"removed":[],"changed":[{"id":"check","kind":"package","changes":[{"path":"inputs.zz","kind":"input","key":"zz","before":1},{"path":"inputs.a","kind":"input","key":"a","before":2,"after":20},{"path":"inputs.m","kind":"input","key":"m","before":{"deep":[1,2]},"after":{"deep":[1,3]}},{"path":"inputs.q","kind":"input","key":"q","after":6}]}]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[]}}',
	},
	{
		name: "已移除种类的节点：解析会丢掉的配置照常比较",
		parses: true,
		before: {
			nodes: [
				entry(),
				{ id: "t", kind: "timer", at: "2026-01-01T00:00:00Z", position: { x: 1, y: 1 } },
				{ id: "f", kind: "feishu_notify", webhook: "https://example.test/hook", text: "甲" },
			],
			edges: [{ from: "entry", to: "t", kind: "chain" }],
		},
		after: {
			nodes: [
				entry(),
				{
					id: "t",
					kind: "timer",
					at: "2026-02-02T00:00:00Z",
					note: "改过",
					position: { x: 1, y: 1 },
				},
				{ id: "s", kind: "sleep", seconds: 5, display_name: "等一会" },
			],
			edges: [{ from: "entry", to: "t", kind: "chain" }],
		},
		golden:
			'{"settings":[],"nodes":{"added":[{"id":"s","kind":"sleep","display_name":"等一会"}],"removed":[{"id":"f","kind":"feishu_notify"}],"changed":[{"id":"t","kind":"timer","changes":[{"path":"at","kind":"other","before":"2026-01-01T00:00:00Z","after":"2026-02-02T00:00:00Z"},{"path":"note","kind":"text","after":"改过"}]}]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[]}}',
	},
	{
		name: "注释框：写了 gray 和不写颜色是一样的",
		parses: true,
		before: {
			nodes: [entry(), check()],
			annotations: [
				{ id: "n1", title: "甲", color: "gray", nodes: ["check"] },
				{ id: "n2", title: "乙" },
				{ id: "n3", title: "丙", color: "blue", subflows: [] },
				{ id: "n5", title: "戊", color: "gray" },
			],
		},
		after: {
			nodes: [entry(), check()],
			annotations: [
				{ id: "n1", title: "甲", nodes: ["check"] },
				{ id: "n2", title: "乙改", color: "gray", note: "说明\n第二行" },
				{ id: "n3", title: "丙", nodes: ["check", "entry"] },
				{ id: "n4", title: "丁", color: "gray" },
			],
		},
		golden:
			'{"settings":[],"nodes":{"added":[],"removed":[],"changed":[]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[{"id":"n4","title":"丁"}],"removed":[{"id":"n5","title":"戊"}],"changed":[{"id":"n2","title":"乙改","changes":[{"path":"title","kind":"name","before":"乙","after":"乙改"},{"path":"note","kind":"text","after":"说明\\n第二行"}]},{"id":"n3","title":"丙","changes":[{"path":"color","kind":"color","before":"blue"},{"path":"nodes","kind":"members","before":[],"after":["check","entry"]}]}]}}',
	},
	{
		name: "设置、入口参数、节点的增删改和移动、连线",
		parses: true,
		before: {
			default_agent: "agent-a",
			nodes: [
				entry([
					{ name: "url", type: "string", required: true, secret: false, default: "http://a" },
					{ name: "gone", type: "number", required: false, secret: false },
				]),
				check({ inputs: { url: "${{ params.url }}" }, timeout: 30, display_name: "  检查  " }),
				{ id: "sub", kind: "subflow_entry", name: "清理", params: [], position: { x: 0, y: 200 } },
				{ id: "task", kind: "async", params: { a: "1", b: "2" }, position: { x: 280, y: 200 } },
				{
					id: "old",
					kind: "package",
					package: "im",
					node: "send",
					display_name: "old",
					position: { x: 560, y: 0 },
				},
			],
			edges: [
				{ from: "entry", to: "check", kind: "chain" },
				{ from: "check", to: "old", kind: "chain" },
				{ from: "sub", to: "task", kind: "chain" },
			],
			packages: { http: "1.0.0", im: "0.3.0" },
		},
		after: {
			default_agent: "agent-b",
			nodes: [
				entry([
					{ name: "url", type: "string", required: false, secret: false, description: "地址" },
					{ name: "added", type: "boolean", required: false, secret: false },
				]),
				check({
					inputs: { url: "${{ params.url }}" },
					timeout: 60,
					agent: "agent-c",
					always: true,
					note: "备注",
					position: { x: 300, y: 10 },
				}),
				{
					id: "sub",
					kind: "subflow_entry",
					name: " 打扫 ",
					params: [],
					position: { x: 0, y: 200 },
				},
				{ id: "task", kind: "async", params: { b: "3", c: "4" }, position: { x: 280, y: 260 } },
				{
					id: "new",
					kind: "package",
					package: "im",
					node: "send",
					display_name: "发消息",
					position: { x: 560, y: 0 },
				},
			],
			edges: [
				{ from: "entry", to: "check", kind: "chain" },
				{ from: "check", to: "new", kind: "chain" },
				{ from: "sub", to: "task", kind: "chain" },
				{ from: "entry", to: "new", kind: "chain" },
			],
			packages: { http: "1.0.0", im: "0.3.0" },
		},
		golden:
			'{"settings":[{"path":"default_agent","kind":"agent","before":"agent-a","after":"agent-b"}],"nodes":{"added":[{"id":"new","kind":"package","display_name":"发消息"}],"removed":[{"id":"old","kind":"package"}],"changed":[{"id":"entry","kind":"entry","changes":[{"path":"params.url.default","kind":"param_item","key":"url","before":"http://a","item":"default"},{"path":"params.url.required","kind":"param_item","key":"url","before":true,"after":false,"item":"required"},{"path":"params.url.description","kind":"param_item","key":"url","after":"地址","item":"description"},{"path":"params.gone","kind":"param","key":"gone","before":{"name":"gone","type":"number","required":false,"secret":false}},{"path":"params.added","kind":"param","key":"added","after":{"name":"added","type":"boolean","required":false,"secret":false}}]},{"id":"check","kind":"package","changes":[{"path":"display_name","kind":"name","before":"检查"},{"path":"always","kind":"other","before":false,"after":true},{"path":"timeout","kind":"seconds","before":30,"after":60},{"path":"note","kind":"text","after":"备注"},{"path":"agent","kind":"agent","after":"agent-c"}]},{"id":"sub","kind":"subflow_entry","display_name":"打扫","changes":[{"path":"name","kind":"name","before":"清理","after":" 打扫 "}]},{"id":"task","kind":"async","changes":[{"path":"params.a","kind":"param_mapping","key":"a","before":"1"},{"path":"params.b","kind":"param_mapping","key":"b","before":"2","after":"3"},{"path":"params.c","kind":"param_mapping","key":"c","after":"4"}]}]},"edges":{"added":[{"from":"check","to":"new","kind":"chain"},{"from":"entry","to":"new","kind":"chain"}],"removed":[{"from":"check","to":"old","kind":"chain"}]},"moved":["check","task"],"annotations":{"added":[],"removed":[],"changed":[]}}',
	},
	{
		name: "升级前保存的顶层字段（便签）不参与比较",
		parses: true,
		before: {
			nodes: [entry(), check({ inputs: { a: 1 } })],
			sticky_notes: [{ id: "note_1", text: "旧便签", position: { x: 0, y: 0 } }],
		},
		after: { nodes: [entry(), check({ inputs: { a: 1 } })] },
		golden:
			'{"settings":[],"nodes":{"added":[],"removed":[],"changed":[]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[]}}',
	},
	{
		name: "解析不了的草稿按原样比较：不补默认值，和对象原型同名的键只认自己的",
		parses: false,
		before: {
			default_agent: "agent-a",
			nodes: [
				entry(),
				// 包节点还没有选节点类型。
				{ id: "draft", kind: "package", package: "http", inputs: { toString: "x", b: 1 } },
			],
			annotations: [{ id: "n1", title: "甲", color: "gray", constructor: "旧字段" }],
		},
		after: {
			nodes: [
				entry(),
				{ id: "draft", kind: "package", package: "http", inputs: { b: 2, constructor: "y" } },
			],
			edges: [{ from: "entry", to: "draft", kind: "chain" }],
			annotations: [{ id: "n1", title: "甲", toString: "新字段" }],
		},
		golden:
			'{"settings":[{"path":"default_agent","kind":"agent","before":"agent-a"}],"nodes":{"added":[],"removed":[],"changed":[{"id":"draft","kind":"package","changes":[{"path":"inputs.toString","kind":"input","key":"toString","before":"x"},{"path":"inputs.b","kind":"input","key":"b","before":1,"after":2},{"path":"inputs.constructor","kind":"input","key":"constructor","after":"y"}]}]},"edges":{"added":[{"from":"entry","to":"draft","kind":"chain"}],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[{"id":"n1","title":"甲","changes":[{"path":"constructor","kind":"other","before":"旧字段"},{"path":"toString","kind":"other","after":"新字段"}]}]}}',
	},
	{
		name: "起点能解析、另一份解析不了",
		parses: false,
		before: { nodes: [entry(), check()], packages: { http: "1.0.0" } },
		after: {
			nodes: [
				entry(),
				{ id: "check", kind: "package", package: "http", position: { x: 280, y: 0 } },
			],
			packages: { http: "1.0.0" },
		},
		golden:
			'{"settings":[],"nodes":{"added":[],"removed":[],"changed":[{"id":"check","kind":"package","changes":[{"path":"always","kind":"other","before":false},{"path":"node","kind":"other","before":"check"}]}]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[]}}',
	},
];

const cases: Case[] = written.map((c) => ({
	...c,
	before: c.before as DiffableDocument,
	after: c.after as DiffableDocument,
}));

const parses = (document: DiffableDocument) =>
	StoredOrchestrationDocument.safeParse(withoutRemovedFields(document)).success;

function frozen<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const item of Object.values(value)) frozen(item);
		Object.freeze(value);
	}
	return value;
}

describe("从同一个起点比较多份文档", () => {
	it.each(cases)("$name", ({ before, after, golden, parses: expected }) => {
		expect(parses(before) && parses(after)).toBe(expected);
		expect(text(diffDocuments(before, after))).toBe(golden);
		expect(text(diffFrom(before)(after))).toBe(golden);
	});

	it("没有差异的两份文档", () => {
		const [first] = cases as [Case];
		const empty = text(diffDocuments(first.before, first.before));
		expect(empty).toBe(
			'{"settings":[],"nodes":{"added":[],"removed":[],"changed":[]},"edges":{"added":[],"removed":[]},"moved":[],"annotations":{"added":[],"removed":[],"changed":[]}}',
		);
		expect(text(diffFrom(first.before)(first.before))).toBe(empty);
	});

	it("同一个起点连着比几份文档，每一次的结果都和单独比的一样", () => {
		// 每一份文档都拿来当起点，和所有文档（含它自己）各比一次，正着、倒着各一轮：前一次比较不影响后一次。
		const documents = cases.flatMap((c) => [c.before, c.after]);
		for (const before of documents) {
			const from = diffFrom(before);
			const alone = documents.map((after) => text(diffDocuments(before, after)));
			expect(documents.map((after) => text(from(after)))).toEqual(alone);
			expect(documents.toReversed().map((after) => text(from(after)))).toEqual(alone.toReversed());
		}
	});

	it("比较不改传进来的文档，也不改上一次的结果", () => {
		for (const { before, after, golden } of cases) {
			// 冻结之后任何一处写入都会抛错。
			const from = diffFrom(frozen(structuredClone(before)));
			const first = from(frozen(structuredClone(after)));
			const kept = text(first);
			expect(kept).toBe(golden);
			from(frozen(structuredClone(before)));
			expect(text(from(frozen(structuredClone(after))))).toBe(golden);
			expect(text(first)).toBe(kept);
		}
	});
});
