import * as C from "../../src/index.js";

// 场景文档的样本：原 schema 的输入（可以缺默认字段、带首尾空白）。响应视图和补缺的测试都用它。

export const REMOVED = C.REMOVED_NODE_KIND_NAMES[0];

export const params = [
	{ name: "a", type: "string" },
	{
		name: "b",
		type: "number",
		required: true,
		secret: true,
		secret_ref: "KEY",
		description: "  说明  ",
	},
	{ name: "c", type: "json", default: { x: [1, { y: null }] } },
];
const common = {
	position: { x: 1, y: -2 },
	note: "  备注\n第二行  ",
	display_name: "  名字  ",
};
export const entry = { id: "e", kind: "entry", ...common, params };
export const subflowEntry = {
	id: "s",
	kind: "subflow_entry",
	position: { x: 0, y: 0 },
	note: " n ",
	name: "清理",
	params,
};
export const asyncNode = { id: "a", kind: "async", ...common, params: { n: "${{ e.n }}" } };
export const stop = { id: "st", kind: "stop_subflow", ...common, always: true, subflow: "s" };
export const pkg = {
	id: "p",
	kind: "package",
	...common,
	always: true,
	package: "std",
	node: "http_get",
	agent: "agent-1",
	inputs: { url: "x", n: { deep: [1] } },
	timeout: 30,
	retries: 2,
	queue_timeout: 60,
};
export const bareNodes = [
	{ id: "e2", kind: "entry" },
	{ id: "s2", kind: "subflow_entry", name: "x" },
	{ id: "a2", kind: "async" },
	{ id: "st2", kind: "stop_subflow" },
	{ id: "p2", kind: "package", package: "std", node: "n" },
];
export const removed = {
	id: "old",
	kind: REMOVED,
	position: { x: 3, y: 4 },
	note: "n",
	display_name: "d",
};
export const annotation = {
	id: "n1",
	title: "  标题  ",
	note: "  说明  ",
	color: "blue",
	nodes: ["p"],
	subflows: ["s"],
};
export const fullDocument = {
	default_agent: "agent-1",
	nodes: [entry, subflowEntry, asyncNode, stop, pkg, removed, ...bareNodes],
	edges: [
		{ from: "e", to: "p", kind: "chain" },
		{ from: "a", to: "s", kind: "dispatch" },
	],
	packages: { std: "1.0.0", other: "dev" },
	annotations: [annotation, { id: "n2", title: "x" }],
};
