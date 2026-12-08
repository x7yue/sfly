// 很长的场景文档：保存、检查、预检、触发都能正常完成；直接写进库里的更长的文档也一样。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REQUEST_BODY_LIMIT_BYTES } from "../src/http/api.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { bytesOf, storeVersion, versionRows } from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 一条很长的链：entry → n0 → n1 → …，每个节点的输入引用上一个节点的输出。 */
function chainDocument(length: number) {
	const nodes: Record<string, unknown>[] = [{ id: "entry", kind: "entry" }];
	const edges: Record<string, unknown>[] = [];
	let previous = "entry";
	for (let i = 0; i < length; i++) {
		const id = `n${i.toString(36)}`;
		nodes.push({
			id,
			kind: "package",
			package: "demo",
			node: "echo",
			...(previous === "entry"
				? {}
				: { inputs: { text: `\${{ nodes.${previous}.outputs.text }}` } }),
		});
		edges.push({ from: previous, to: id, kind: "chain" });
		previous = id;
	}
	return { default_agent: "agent-a", nodes, edges, packages: { demo: "1.0.0" } };
}

/** 给定大小内最长的链。 */
function longestChain(limit: number) {
	let low = 1;
	let high = Math.ceil(limit / 40);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (bytesOf(chainDocument(middle)) <= limit) low = middle;
		else high = middle - 1;
	}
	return chainDocument(low);
}

/** 保存请求的外壳（`base_version`、`strict` 等）占的字节。 */
const ENVELOPE_BYTES = 200;

describe("很长的场景文档", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	const document = longestChain(REQUEST_BODY_LIMIT_BYTES - ENVELOPE_BYTES);

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", {
			echo: { inputs: { properties: { text: { type: "string" } } }, outputs: ["text"] },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("测试用的长文档是允许保存的最长的那一类", () => {
		expect(bytesOf(document)).toBeGreaterThan(REQUEST_BODY_LIMIT_BYTES * 0.9);
	});

	it("保存、严格保存、检查、预检和触发都正常完成", async () => {
		const id = await api.createOrchestration("长文档");

		const saved = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
		expect(saved.status, await saved.clone().text()).toBe(201);
		expect(((await saved.json()) as { warnings: unknown[] }).warnings).toEqual([]);

		const strict = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 1,
			document,
			strict: true,
		});
		expect(strict.status, await strict.clone().text()).toBe(201);
		expect(await versionRows(cp, id)).toBe(2);

		const checked = await api.post(`/orchestrations/${id}/check`, { base_version: 2, document });
		expect(checked.status, await checked.clone().text()).toBe(200);
		expect(((await checked.json()) as { warnings: unknown[] }).warnings).toEqual([]);

		const preflight = await api.getJson<{ problems: unknown[] }>(`/orchestrations/${id}/preflight`);
		expect(preflight.problems).toEqual([]);

		const run = await api.trigger(id);
		expect(run.status, await run.clone().text()).toBe(201);
	}, 120_000);

	it("有问题的长文档也是：告警照常返回，严格保存按告警拦下，已存的版本不多不少", async () => {
		const broken = structuredClone(document);
		const last = broken.nodes.at(-1) as { inputs?: Record<string, unknown> };
		last.inputs = { text: "${{ nodes.ghost.outputs.text }}" };
		const id = await api.createOrchestration("长文档有问题");

		const strict = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document: broken,
			strict: true,
		});
		expect(strict.status).toBe(400);
		expect(await versionRows(cp, id)).toBe(0);

		const saved = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document: broken,
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		const { warnings } = (await saved.json()) as { warnings: { code: string }[] };
		expect(warnings.map((w) => w.code)).toEqual(["reference_unknown_node"]);
		expect(await versionRows(cp, id)).toBe(1);
	}, 120_000);
});

describe("嵌套很深的输入值和输入声明", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	const DEPTH = 400;
	const FREE_DEPTH = 2500;

	/** 套了 depth 层对象的值，最里面是 leaf。 */
	const nested = (depth: number, leaf: unknown) => {
		let value = leaf;
		for (let i = 0; i < depth; i++) value = { a: value };
		return value;
	};
	const declared = (depth: number) => {
		let schema: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < depth; i++) schema = { type: "object", properties: { a: schema } };
		return schema;
	};
	const documentWith = (value: unknown, free: unknown = {}) => ({
		default_agent: "agent-a",
		nodes: [
			{ id: "entry", kind: "entry" },
			{ id: "a", kind: "package", package: "deep", node: "echo", inputs: { text: value, free } },
		],
		edges: [{ from: "entry", to: "a", kind: "chain" }],
		packages: { deep: "1.0.0" },
	});

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "deep", "1.0.0", {
			echo: {
				inputs: { properties: { text: declared(DEPTH), free: { type: "object" } } },
				outputs: ["text"],
			},
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("符合声明的值：保存、严格保存、检查、预检和触发都正常完成，没有警告", async () => {
		const document = documentWith(nested(DEPTH, "x"), nested(FREE_DEPTH, "x"));
		const id = await api.createOrchestration("深层的值");
		const saved = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
		expect(saved.status, await saved.clone().text()).toBe(201);
		expect(((await saved.json()) as { warnings: unknown[] }).warnings).toEqual([]);
		const strict = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 1,
			document,
			strict: true,
		});
		expect(strict.status, await strict.clone().text()).toBe(201);
		const checked = await api.post(`/orchestrations/${id}/check`, { base_version: 2, document });
		expect(checked.status, await checked.clone().text()).toBe(200);
		expect(((await checked.json()) as { warnings: unknown[] }).warnings).toEqual([]);
		const preflight = await api.getJson<{ problems: unknown[] }>(`/orchestrations/${id}/preflight`);
		expect(preflight.problems).toEqual([]);
	}, 120_000);

	it("符合声明的值：触发正常完成", async () => {
		const document = documentWith(nested(DEPTH, "x"), nested(DEPTH, "x"));
		const id = await api.createOrchestration("深层的值触发");
		const saved = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
		expect(saved.status, await saved.clone().text()).toBe(201);
		const run = await api.trigger(id);
		expect(run.status, await run.clone().text()).toBe(201);
	}, 120_000);

	it("不符合声明的值：警告、严格保存和预检照常按检查结果回答", async () => {
		const document = documentWith(nested(DEPTH, 5), nested(FREE_DEPTH, 5));
		const id = await api.createOrchestration("深层的值不符");
		const strict = await api.post(`/orchestrations/${id}/versions`, {
			base_version: 0,
			document,
			strict: true,
		});
		expect(strict.status, await strict.clone().text()).toBe(400);
		expect(await versionRows(cp, id)).toBe(0);
		const saved = await api.post(`/orchestrations/${id}/versions`, { base_version: 0, document });
		expect(saved.status, await saved.clone().text()).toBe(201);
		const { warnings } = (await saved.json()) as { warnings: { code: string }[] };
		expect(warnings.map((w) => w.code)).toEqual(["input_type_mismatch"]);
		const preflight = await api.getJson<{ problems: { code: string }[] }>(
			`/orchestrations/${id}/preflight`,
		);
		expect(preflight.problems.map((p) => p.code)).toContain("input_type_mismatch");
		const run = await api.trigger(id);
		expect(run.status, await run.clone().text()).toBe(400);
	}, 120_000);
});

describe("直接写进库里的很长的场景文档", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	// 库里已有的文档可以比一次请求能保存的更长。
	const legacy = longestChain(1536 * 1024);

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", {
			echo: { inputs: { properties: { text: { type: "string" } } }, outputs: ["text"] },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	}, 120_000);

	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("打开、预检、触发、恢复、复制都正常，不需要任何迁移", async () => {
		expect(bytesOf(legacy)).toBeGreaterThan(REQUEST_BODY_LIMIT_BYTES);
		const id = await api.createOrchestration("库里的长文档");
		await storeVersion(cp, id, legacy);

		const head = await api.getJson<{ document: { nodes: unknown[] } }>(
			`/orchestrations/${id}/head`,
		);
		expect(head.document.nodes).toHaveLength(legacy.nodes.length);

		const preflight = await api.getJson<{ problems: unknown[] }>(`/orchestrations/${id}/preflight`);
		expect(preflight.problems).toEqual([]);

		const run = await api.trigger(id);
		expect(run.status, await run.clone().text()).toBe(201);

		const restored = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
		expect(restored.status, await restored.clone().text()).toBe(201);
		expect(await versionRows(cp, id)).toBe(2);

		const copied = await api.post(`/orchestrations/${id}/copy`, { name: "副本" });
		expect(copied.status, await copied.clone().text()).toBe(201);
	}, 180_000);

	it("局部编辑后保存也行：新版本照常存下，带着警告", async () => {
		const id = await api.createOrchestration("库里的长文档改一处");
		await storeVersion(cp, id, legacy);
		const edited = await api.post(`/orchestrations/${id}/edits`, {
			base_version: 1,
			operations: [{ op: "add_node", package: "demo", node: "echo", after: "entry" }],
		});
		expect(edited.status, (await edited.clone().text()).slice(0, 300)).toBe(201);
		expect(await versionRows(cp, id)).toBe(2);
	}, 180_000);
});
