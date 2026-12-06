// 控制面真实返回的响应，按契约里这个路由的响应 schema 解析：解析的结果和收到的 JSON 一个字节都不差。
// 覆盖场景文档、节点包和节点类型、运行的指标目录、待批准操作的摘要这几类响应。
import { httpContract, type RouteDef } from "@sfly/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { nodePackageArchive, publishInit, publishPackage } from "./support/package-archive.js";
import { pendingOpsPlane } from "./support/pending-ops-plane.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 收到的响应文本按契约里这个路由的响应 schema 解析，返回（原始 JSON，解析结果）。 */
function parsedBy(method: string, path: string, text: string) {
	const route = httpContract.find((d: RouteDef) => d.method === method && d.path === path);
	if (!route || !("response" in route)) throw new Error(`契约里没有 ${method} ${path} 的响应`);
	const json = JSON.parse(text) as unknown;
	return { json, parsed: (route.response as { parse(v: unknown): unknown }).parse(json) };
}

/** 这个文件里断言用到的响应字段。 */
interface Body {
	number: number;
	document: { annotations: unknown[]; nodes: unknown[] };
	metrics: unknown[];
	charts: { title: string; default: unknown }[];
	nodes: { metrics: unknown[]; charts: { title: string; default: unknown }[] }[];
	operations: { summary: { state: string } }[];
	summary: { state: string };
}

/** 响应和按 schema 解析的结果一样。 */
function expectRoundtrip(method: string, path: string, text: string) {
	const { json, parsed } = parsedBy(method, path, text);
	expect(parsed, `${method} ${path}`).toStrictEqual(json);
	return json as Body;
}

const LOAD = {
	outputs: [],
	metrics: [
		{ name: "tps", unit: "req/s", kind: "gauge" as const },
		{ name: "conn_tps", unit: "req/s", kind: "gauge" as const, labels: ["host"] },
		{ name: "requests", unit: "", kind: "counter" as const },
	],
	charts: [
		{ title: "TPS", type: "area" as const, metrics: ["tps"] },
		{ title: "各连接", type: "line" as const, metrics: ["tps", "conn_tps"] },
	],
	primary_metric: "tps",
};

describe("响应：解析后和收到的一样", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	const agents: FakeAgent[] = [];

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	const text = async (res: Response, status = 200) => {
		const body = await res.text();
		expect(res.status, body).toBe(status);
		return body;
	};

	/** 每种节点、带成员的注释框、带说明和默认值的参数、首尾没有空白的备注和名字。 */
	const FULL = {
		default_agent: "agent-a",
		nodes: [
			{
				id: "entry",
				kind: "entry",
				position: { x: 0, y: 0 },
				note: "入口",
				display_name: "开始",
				params: [
					{ name: "n", type: "string", required: true, description: "次数" },
					{ name: "k", type: "string", secret: true },
				],
			},
			{ id: "spawn", kind: "async", params: { n: "${{ params.n }}" } },
			{ id: "load", kind: "package", package: "bench", node: "load", inputs: {}, timeout: 30 },
			{ id: "stop", kind: "stop_subflow", subflow: "mon" },
			{ id: "mon", kind: "subflow_entry", name: "监控", params: [] },
			{ id: "watch", kind: "package", package: "bench", node: "load" },
		],
		edges: [
			{ from: "entry", to: "spawn", kind: "chain" },
			{ from: "spawn", to: "load", kind: "chain" },
			{ from: "load", to: "stop", kind: "chain" },
			{ from: "mon", to: "watch", kind: "chain" },
			{ from: "spawn", to: "mon", kind: "dispatch" },
		],
		packages: { bench: "1.0.0" },
		annotations: [{ id: "a1", title: "分组", color: "blue", nodes: ["load"], subflows: [] }],
	};

	describe("场景文档", () => {
		beforeEach(async () => {
			await publishPackage(cp, "bench", "1.0.0", { load: LOAD });
		});

		it("最新版本、历史版本、保存、局部编辑、恢复", async () => {
			const id = await api.createOrchestration("文档");
			const saved = await text(
				await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document: FULL }),
				201,
			);
			const savedJson = expectRoundtrip("POST", "/orchestrations/:id/versions", saved);
			expect(savedJson.number).toBe(1);

			const head = expectRoundtrip(
				"GET",
				"/orchestrations/:id/head",
				await text(await api.get(`/orchestrations/${id}/head`)),
			);
			expect(head.document.annotations).toHaveLength(1);
			expect(head.document.nodes).toHaveLength(6);

			const edited = await text(
				await api.post(`/orchestrations/${id}/edits`, {
					base_version: 1,
					operations: [{ op: "set", node: "load", field: "display_name", value: "压测" }],
				}),
				201,
			);
			expectRoundtrip("POST", "/orchestrations/:id/edits", edited);

			expectRoundtrip(
				"GET",
				"/orchestrations/:id/versions/:number",
				await text(await api.get(`/orchestrations/${id}/versions/1`)),
			);
			expectRoundtrip(
				"GET",
				"/orchestrations/:id/versions/:number",
				await text(await api.get(`/orchestrations/${id}/versions/2`)),
			);

			const restored = await text(
				await api.postEmpty(`/orchestrations/${id}/versions/1/restore`),
				201,
			);
			expectRoundtrip("POST", "/orchestrations/:id/versions/:number/restore", restored);
		});
	});

	describe("节点包和节点类型", () => {
		it("发布、版本、节点类型（指标、图表、说明）", async () => {
			const archive = nodePackageArchive("bench", "1.0.0", { load: LOAD });
			const published = await text(
				await cp.fetch("/projects/default/packages", publishInit(archive)),
				201,
			);
			expectRoundtrip("POST", "/projects/:project/packages", published);

			expectRoundtrip(
				"GET",
				"/projects/:project/packages/:name/versions/:version",
				await text(await cp.fetch("/projects/default/packages/bench/versions/1.0.0")),
			);
			const node = expectRoundtrip(
				"GET",
				"/projects/:project/packages/:name/versions/:version/nodes/:node",
				await text(await cp.fetch("/projects/default/packages/bench/versions/1.0.0/nodes/load")),
			);
			expect(node.metrics).toHaveLength(3);
			expect(node.charts.map((c) => c.title)).toEqual(expect.arrayContaining(["TPS", "各连接"]));
			expect(node.charts.every((c) => typeof c.default === "boolean")).toBe(true);
		});
	});

	describe("运行的指标目录", () => {
		it("指标声明、图表（带默认标记）", async () => {
			await publishPackage(cp, "bench", "1.0.0", { load: LOAD });
			const agent = await FakeAgent.connect(
				cp.grpcUrl,
				{ name: "agent-a", devPackages: [] },
				{ clock: cp.clock },
			);
			agents.push(agent);
			const id = await api.orchestrationWith({
				default_agent: "agent-a",
				nodes: [
					{ id: "entry", kind: "entry" },
					{ id: "load", kind: "package", package: "bench", node: "load" },
				],
				edges: [{ from: "entry", to: "load", kind: "chain" }],
				packages: { bench: "1.0.0" },
			});
			const runId = await api.triggerOk(id);
			const task: AssignedTask = await agent.nextAssign();
			const start = Date.UTC(2026, 0, 1) / 1000;
			agent.metrics(task, [
				["tps", start, 10],
				["tps", start + 1, 12],
			]);
			await agent.succeed(task);
			const catalog = expectRoundtrip(
				"GET",
				"/runs/:id/metrics",
				await text(await cp.fetch(`/runs/${runId}/metrics`)),
			);
			expect(catalog.nodes[0]?.metrics).toHaveLength(3);
			expect(catalog.nodes[0]?.charts.map((c) => c.title)).toEqual(
				expect.arrayContaining(["TPS", "各连接"]),
			);
			expect(catalog.nodes[0]?.charts.every((c) => typeof c.default === "boolean")).toBe(true);
		});
	});
});

describe("响应：待批准操作的摘要", () => {
	const plane = pendingOpsPlane();

	it("列表和单条的摘要解析后和收到的一样", async () => {
		const { sessionWithToken, scenarioIn, submitSave, send } = plane;
		const { sessionId, token } = await sessionWithToken();
		const id = await scenarioIn();
		const operation = await submitSave(token, id, 1, "b");
		const list = expectRoundtrip(
			"GET",
			"/sessions/:id/operations",
			await (await send("GET", `/sessions/${sessionId}/operations`, token)).text(),
		);
		expect(list.operations[0]?.summary.state).toBe("computed");
		const one = expectRoundtrip(
			"GET",
			"/sessions/:id/operations/:operation",
			await (await send("GET", `/sessions/${sessionId}/operations/${operation.id}`, token)).text(),
		);
		expect(one.summary.state).toBe("computed");
	});
});
