// json secret 参数打码的三个测试文件共用的夹具（#1026）：常量、场景、起控制面和假 Agent、等日志、按契约解析运行视图。
// json-secret-params.test.ts、json-secret-params-actions.test.ts、json-secret-params-texts.test.ts 都从这里取，
// 外层 describe 的名字在三个文件里相同，fullName 不变。
import { runsApi } from "@sfly/schema";
import { expect } from "vitest";
import { ApiClient, type RunView } from "./api-client.js";
import { eventually } from "./eventually.js";
import { FakeAgent } from "./fake-agent.js";
import { publishPackage } from "./package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

export const MASK = "******";
const LEAVES = ["test-leaf-one", "test-leaf-two", "test-leaf-three", "test-leaf-four"];
/** 对象里的数字叶子：写出来不少于 4 个字符，按值打码（挑了一个不会碰巧出现在时间戳、ID 里的数）。 */
export const NUMBER_LEAF = 8260413;
export const OPTS = {
	key: "test-leaf-one",
	nested: { deep: "test-leaf-two", list: ["test-leaf-three"] },
	port: NUMBER_LEAF,
};
export const ARRAY = ["test-leaf-four", ["test-leaf-one"]];
/** 任何一个出口的文本里都不能出现的：字符串叶子和数字叶子。 */
export const LEAKS = [...LEAVES, String(NUMBER_LEAF)];

/** entry(opts: json secret) → a → b → x（opts 经参数映射传给子流程）；子流程 sub(o: json，没有声明 secret) → s1。 */
export const scenario = (type: "json" = "json") => ({
	default_agent: "agent-a",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			params: [
				{ name: "opts", type, secret: true },
				{ name: "list", type, secret: true },
			],
		},
		{
			id: "a",
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: { opts: "${{ params.opts }}" },
		},
		{ id: "b", kind: "package", package: "stub", node: "echo" },
		{ id: "x", kind: "async", params: { o: "${{ params.opts }}" } },
		{ id: "sub", kind: "subflow_entry", name: "inner", params: [{ name: "o", type }] },
		{ id: "s1", kind: "package", package: "stub", node: "echo", inputs: { o: "${{ params.o }}" } },
	],
	edges: [
		{ from: "entry", to: "a", kind: "chain" },
		{ from: "a", to: "b", kind: "chain" },
		{ from: "b", to: "x", kind: "chain" },
		{ from: "x", to: "sub", kind: "dispatch" },
		{ from: "sub", to: "s1", kind: "chain" },
	],
	packages: { stub: "1.0.0" },
});
export interface Plane {
	cp: TestControlPlane;
	api: ApiClient;
	agent: FakeAgent;
}

/** 起一个控制面和一个假 Agent（`clock`：动作的时间用），发布 stub 包，跑完之后清理。 */
export async function withPlane(
	fn: (plane: Plane) => Promise<void>,
	options: { logger?: boolean } = {},
): Promise<void> {
	const cp = await startTestControlPlane(options);
	const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
	try {
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await fn({ cp, api: new ApiClient(cp), agent });
	} finally {
		await agent.disconnect();
		await cp.close();
	}
}
export interface ParamDecl {
	name: string;
	type: "string" | "number" | "boolean" | "json";
	secret?: boolean;
	default?: unknown;
	secret_ref?: string;
}

/** entry(params) → 节点 a、b、c…（依次相连，每个把入口参数都当输入）。 */
export const chainScenario = (params: ParamDecl[], nodes: string[] = ["a"]) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params },
		...nodes.map((id) => ({
			id,
			kind: "package",
			package: "stub",
			node: "echo",
			inputs: Object.fromEntries(params.map((p) => [p.name, `\${{ params.${p.name} }}`])),
		})),
	],
	edges: ["entry", ...nodes].slice(1).map((to, i) => ({
		from: ["entry", ...nodes][i],
		to,
		kind: "chain",
	})),
	packages: { stub: "1.0.0" },
});
/** 等一个任务的日志写够 `count` 行，返回每一行的文字（日志是异步写入的）。 */
export async function logTexts(api: ApiClient, taskId: string, count: number): Promise<string[]> {
	let texts: string[] = [];
	await eventually(async () => {
		const page = await api.getJson<{ lines: Array<{ text: string }> }>(`/tasks/${taskId}/logs`);
		texts = page.lines.map((l) => l.text);
		expect(texts).toHaveLength(count);
	});
	return texts;
}

/** 运行视图按契约解析（schema 不认的形状会抛错），返回解析前的 JSON。 */
export async function parsedRun(api: ApiClient, runId: string): Promise<RunView> {
	const body = await api.getJson<unknown>(`/runs/${runId}`);
	runsApi.get.response.parse(body);
	return body as RunView;
}
