// 警告很多、名字很长的文档：保存、检查、预检的警告合并成摘要，名称和名单只显示一部分；正常规模的文档警告原样不变。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REQUEST_BODY_LIMIT_BYTES } from "../src/http/api.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { bytesOf } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

type Json = Record<string, unknown>;

const MAX_RATIO = 800;

function chained(nodes: Json[]) {
	const all: Json[] = [{ id: "entry", kind: "entry" }, ...nodes];
	const edges: Json[] = [];
	let previous = "entry";
	for (const node of nodes) {
		edges.push({ from: previous, to: node.id, kind: "chain" });
		previous = node.id as string;
	}
	return { nodes: all, edges };
}

const documentOf = (nodes: Json[], edges: Json[]) => ({
	default_agent: "agent-a",
	nodes,
	edges,
	packages: { demo: "1.0.0", wide: "1.0.0", req: "1.0.0", multi: "1.0.0" },
});

/** 节点 ID 很长、每个节点带很多输入。 */
function longIds() {
	const { nodes, edges } = chained(
		Array.from({ length: 30 }, (_, i) => ({
			id: `${"n".repeat(300)}${i}`,
			kind: "package",
			package: "demo",
			node: "fetch",
			inputs: Object.fromEntries(
				Array.from({ length: 40 }, (_, j) => [
					`bad_${j}`,
					`\${{ nodes.${"g".repeat(300)}.outputs.x }}`,
				]),
			),
		})),
	);
	return documentOf(nodes, edges);
}

/** 很多节点停止同一个名字很长的子流程。 */
function longSubflowName() {
	const { nodes, edges } = chained(
		Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, kind: "stop_subflow", subflow: "sf" })),
	);
	nodes.push({ id: "sf", kind: "subflow_entry", name: "S".repeat(5000) });
	return documentOf(nodes, edges);
}

/** 节点类型声明了很多输入（名字很长），文档里每个节点又写了很多没有声明的输入。 */
function manyDeclared() {
	const { nodes, edges } = chained(
		Array.from({ length: 30 }, (_, i) => ({
			id: `p${i}`,
			kind: "package",
			package: "wide",
			node: "fetch",
			inputs: Object.fromEntries(Array.from({ length: 21 }, (_, j) => [`q${j}`, "v"])),
		})),
	);
	return documentOf(nodes, edges);
}

/** 声明的输入名很长、用的是汉字，文档里只有一个节点，没声明的输入很多。 */
function multiByteDeclared() {
	const { nodes, edges } = chained([
		{
			id: "p0",
			kind: "package",
			package: "multi",
			node: "fetch",
			inputs: Object.fromEntries(Array.from({ length: 21 }, (_, j) => [`q${j}`, "v"])),
		},
	]);
	return documentOf(nodes, edges);
}

/** 节点类型有很多必填的输入，文档里的节点什么也没写。 */
function manyRequired() {
	const { nodes, edges } = chained(
		Array.from({ length: 100 }, (_, i) => ({
			id: `p${i}`,
			kind: "package",
			package: "req",
			node: "fetch",
		})),
	);
	return documentOf(nodes, edges);
}

describe("警告很多、名称很长的文档", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", {
			fetch: { inputs: { properties: { url: { type: "string" } } }, outputs: ["body"] },
		});
		await publishPackage(cp, "wide", "1.0.0", {
			fetch: {
				inputs: {
					properties: Object.fromEntries(
						Array.from({ length: 100 }, (_, i) => [`${"d".repeat(200)}${i}`, { type: "string" }]),
					),
				},
				outputs: ["body"],
			},
		});
		await publishPackage(cp, "multi", "1.0.0", {
			fetch: {
				inputs: {
					properties: Object.fromEntries(
						Array.from({ length: 100 }, (_, i) => [
							`${"中".repeat(78)}${String.fromCodePoint(0x4e00 + i).repeat(2)}`,
							{ type: "string" },
						]),
					),
				},
				outputs: ["body"],
			},
		});
		const required = Array.from({ length: 200 }, (_, i) => `${"r".repeat(100)}${i}`);
		await publishPackage(cp, "req", "1.0.0", {
			fetch: {
				inputs: {
					properties: Object.fromEntries(required.map((name) => [name, { type: "string" }])),
					required,
				},
				outputs: ["body"],
			},
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	const constructions: [string, () => Json][] = [
		["节点 ID 很长、节点带很多输入", longIds],
		["很多节点引用同一个名字很长的子流程", longSubflowName],
		["类型声明了很多输入、文档里又有很多没声明的输入", manyDeclared],
		["类型声明的输入名很长、用的是汉字", multiByteDeclared],
		["类型有很多必填的输入、文档里的节点什么也没写", manyRequired],
	];
	for (const [name, build] of constructions) {
		it(`${name}：警告合并成摘要，名称和名单只显示一部分，保存、检查、预检照常完成`, async () => {
			const document = build();
			const size = bytesOf(document);
			expect(size).toBeLessThan(REQUEST_BODY_LIMIT_BYTES - 200);
			const id = await api.createOrchestration(`警告的大小 ${name}`);

			const checked = await api.post(`/orchestrations/${id}/check`, { base_version: 0, document });
			expect(checked.status, (await checked.clone().text()).slice(0, 300)).toBe(200);
			const checkedWarnings = ((await checked.json()) as { warnings: unknown[] }).warnings;
			expect(checkedWarnings.length).toBeGreaterThan(0);
			expect(bytesOf(checkedWarnings) / size).toBeLessThanOrEqual(MAX_RATIO);

			const saved = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
			expect(saved.status, (await saved.clone().text()).slice(0, 300)).toBe(201);
			const savedWarnings = ((await saved.json()) as { warnings: unknown[] }).warnings;
			expect(savedWarnings.length).toBeGreaterThan(0);
			expect(bytesOf(savedWarnings) / size).toBeLessThanOrEqual(MAX_RATIO);

			const preflight = await api.getJson<{ problems: unknown[] }>(
				`/orchestrations/${id}/preflight`,
			);
			expect(bytesOf(preflight.problems) / size).toBeLessThanOrEqual(MAX_RATIO);
		}, 120_000);
	}

	it("正常规模的文档：保存的警告文字和位置没有任何变化", async () => {
		const { nodes, edges } = chained([
			{ id: "a", kind: "package", package: "demo", node: "fetch", inputs: { urll: "x" } },
		]);
		const id = await api.createOrchestration("正常规模");
		const saved = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document: documentOf(nodes, edges),
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		const warnings = ((await saved.json()) as { warnings: Json[] }).warnings;
		expect(warnings.map((w) => [w.code, w.node_id, w.input, w.message])).toEqual([
			[
				"input_not_declared",
				"a",
				"urll",
				"节点 a 的输入 urll 没有声明：节点类型 fetch 声明的输入有 url；是不是想写 url？",
			],
		]);
	});
});
