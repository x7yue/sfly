// 指标测试的三个文件共用的常量（#1026）：2026-01-01 之后的秒与 ISO 写法，以及触发运行用的场景文档。
// 三个文件里顶层 describe 的名字都不变，fullName 不变。

/** 2026-01-01T00:00:00Z 之后第 s 秒（Unix 秒）。 */
export const at = (s: number) => Date.UTC(2026, 0, 1) / 1000 + s;
export const iso = (s: number) => new Date(at(s) * 1000).toISOString();

export const ORCHESTRATION = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "load", kind: "package", package: "bench", node: "load" },
	],
	edges: [{ from: "entry", to: "load", kind: "chain" }],
	packages: { bench: "1.0.0" },
};
