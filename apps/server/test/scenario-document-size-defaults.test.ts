// 场景文档大小上限，用真实的上限常量。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { OrchestrationDocument, SCENARIO_DOCUMENT_MAX_BYTES } from "@sfly/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REQUEST_BODY_LIMIT_BYTES } from "../src/http/api.js";
import { ApiClient } from "./support/api-client.js";
import { publishPackage } from "./support/package-archive.js";
import {
	bytesOf,
	documentWithUrl,
	paddedDocument,
	problem,
	SizeProbe,
	storeVersion,
	versionRows,
} from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const L = SCENARIO_DOCUMENT_MAX_BYTES;
const MiB = 1024 * 1024;
const SLACK = 4096;

/** 入口接一串包节点。 */
const chainOfNodes = (count: number, each: number) =>
	OrchestrationDocument.parse({
		nodes: [
			{ id: "entry", kind: "entry", params: [], position: { x: 0, y: 0 } },
			...Array.from({ length: count }, (_, i) => ({
				id: `n${i}`,
				kind: "package",
				package: "http",
				node: "get",
				position: { x: 200 * (i + 1), y: 0 },
				inputs: { url: "x".repeat(each) },
			})),
		],
		edges: Array.from({ length: count }, (_, i) => ({
			from: i === 0 ? "entry" : `n${i - 1}`,
			to: `n${i}`,
			kind: "chain",
		})),
		packages: { http: "1.0.0" },
		annotations: [],
	});

describe("真实的上限", () => {
	const probe = new SizeProbe();
	let cp: TestControlPlane;
	let api: ApiClient;

	beforeAll(async () => {
		cp = await startTestControlPlane({ scenarioSizeHooks: probe.hooks });
		api = new ApiClient(cp);
		await publishPackage(cp, "http", "1.0.0", {
			get: {
				outputs: ["body"],
				inputs: { properties: { url: { type: "string" } }, required: ["url"] },
			},
		});
	});
	afterAll(async () => {
		await cp.close();
	});
	afterEach(() => {
		probe.reset();
		vi.restoreAllMocks();
	});

	const save = (id: string, document: unknown, base: number) =>
		api.post(`/orchestrations/${id}/versions`, { base_version: base, document });
	const edit = async (id: string, operations: unknown[]) =>
		api.post(`/orchestrations/${id}/edits`, {
			base_version: await api.headVersion(id),
			operations,
		});
	const addNode = (pad: number, after: string) => ({
		op: "add_node",
		package: "http",
		node: "get",
		after,
		inputs: { url: "y".repeat(pad) },
	});
	const countsOf = () => probe.of("count");

	it("保存与编辑", async () => {
		const id = await api.createOrchestration("典型");
		const first = await save(id, paddedDocument(900_000), 0);
		expect(first.status, await first.clone().text()).toBe(201);
		const grown = await edit(id, [addNode(900_000, "pad")]);
		expect(grown.status, (await grown.clone().text()).slice(0, 300)).toBe(201);
		expect(await versionRows(cp, id)).toBe(2);
		const over = await problem(await edit(id, [addNode(900_000, "pad")]));
		expect(over.status).toBe(400);
		expect(over.code).toBe("invalid_document");
		expect(await versionRows(cp, id)).toBe(2);
		const head = await api.getJson<{ document: { nodes: Array<{ id: string }> } }>(
			`/orchestrations/${id}/head`,
		);
		const added = head.document.nodes.find((node) => node.id !== "entry" && node.id !== "pad");
		expect(added).toBeDefined();
		const removed = await edit(id, [{ op: "remove_node", node: added?.id }]);
		expect(removed.status, (await removed.clone().text()).slice(0, 300)).toBe(201);
		expect(await versionRows(cp, id)).toBe(3);
	});

	it("请求 1", async () => {
		const id = await api.createOrchestration("大请求");
		const document = paddedDocument(REQUEST_BODY_LIMIT_BYTES - 4096);
		const body = JSON.stringify({ base_version: 0, document });
		expect(Buffer.byteLength(body)).toBeLessThan(REQUEST_BODY_LIMIT_BYTES);
		expect(Buffer.byteLength(body)).toBeGreaterThan(REQUEST_BODY_LIMIT_BYTES - 8192);
		const ok = await save(id, document, 0);
		expect(ok.status, (await ok.clone().text()).slice(0, 300)).toBe(201);
		const tooBig = await cp.fetch(`/orchestrations/${id}/versions`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-sfly-nickname": "tester" },
			body: JSON.stringify({ base_version: 1, pad: "x".repeat(REQUEST_BODY_LIMIT_BYTES) }),
		});
		expect(tooBig.status).toBe(413);
	});

	it("上限对照", () => {
		expect(SCENARIO_DOCUMENT_MAX_BYTES).toBeGreaterThanOrEqual(2 * REQUEST_BODY_LIMIT_BYTES);
	});

	it("编辑被拒", async () => {
		const id = await api.createOrchestration("不整串化");
		await storeVersion(cp, id, OrchestrationDocument.parse(paddedDocument(1_500_000)));
		const grown = await edit(id, [addNode(300_000, "pad")]);
		expect(grown.status, (await grown.clone().text()).slice(0, 300)).toBe(201);
		const lengths: number[] = [];
		const real = JSON.stringify;
		vi.spyOn(JSON, "stringify").mockImplementation(((...args: Parameters<typeof real>) => {
			const text = real(...args);
			lengths.push(text?.length ?? 0);
			return text;
		}) as typeof JSON.stringify);
		const over = await problem(await edit(id, [addNode(700_000, "pad")]));
		vi.restoreAllMocks();
		expect(over, JSON.stringify(over).slice(0, 300)).toMatchObject({
			status: 400,
			code: "invalid_document",
		});
		expect(lengths.length).toBeGreaterThan(0);
		expect(Math.max(...lengths)).toBeLessThan(L);
	});

	describe("存量文档", () => {
		const expectBounded = () => {
			const counts = countsOf();
			expect(counts.length).toBeGreaterThan(0);
			let open = false;
			for (const event of probe.events) {
				if (event.kind === "transaction") open = event.phase === "open";
				if (event.kind === "count") expect(open, "事务里不该计数").toBe(false);
			}
			for (const count of counts) {
				const cap = Number.isFinite(count.stopAfter) ? count.stopAfter : count.bytes;
				expect(count.unitsRead).toBeLessThanOrEqual(cap + SLACK);
			}
		};

		it("存量文档 1", async () => {
			const id = await api.createOrchestration("几十MiB");
			await storeVersion(cp, id, chainOfNodes(3, MiB));
			const bigHead = await storeVersion(cp, id, chainOfNodes(40, MiB));
			expect(bigHead).toBe(2);

			probe.reset();
			const removals = Array.from({ length: 37 }, (_, i) => ({
				op: "remove_node",
				node: `n${i + 3}`,
			}));
			const shrunk = await edit(id, removals);
			expect(shrunk.status, (await shrunk.clone().text()).slice(0, 300)).toBe(201);
			expectBounded();
			expect(countsOf().some((count) => count.stopAfter > L)).toBe(true);

			const again = await storeVersion(cp, id, chainOfNodes(40, MiB));
			probe.reset();
			const restored = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
			expect(restored.status, (await restored.clone().text()).slice(0, 300)).toBe(201);
			expect(again).toBe(4);
			expectBounded();
		}, 120_000);

		it("存量文档 2", async () => {
			const headUnits = async (headNodes: number) => {
				const id = await api.createOrchestration(`存量${headNodes}`);
				await storeVersion(cp, id, chainOfNodes(headNodes, MiB));
				probe.reset();
				const removals = Array.from({ length: headNodes - 3 }, (_, i) => ({
					op: "remove_node",
					node: `n${i + 3}`,
				}));
				const res = await edit(id, removals);
				expect(res.status, (await res.clone().text()).slice(0, 200)).toBe(201);
				const counts = countsOf();
				const headCount = counts[counts.length - 1];
				expect(headCount?.complete).toBe(false);
				return headCount?.unitsRead ?? 0;
			};
			const small = await headUnits(4);
			const big = await headUnits(40);
			expect(Math.abs(big - small)).toBeLessThanOrEqual(SLACK);
		}, 120_000);
	});
});

describe("版本写入", () => {
	const files = (dir: string): string[] =>
		readdirSync(dir).flatMap((name) => {
			const path = join(dir, name);
			return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
		});

	it("版本写入出口", () => {
		const root = join(import.meta.dirname, "..", "src");
		const writers = files(root)
			.filter((path) => !path.includes(`${join("src", "db", "migrations")}`))
			.filter((path) => {
				const text = readFileSync(path, "utf8");
				return (
					/(insert|update|delete)\(\s*orchestrationVersions\b/.test(text) ||
					/(insert\s+into|update|delete\s+from)\s+orchestration_versions\b/i.test(text)
				);
			})
			.map((path) => path.slice(root.length + 1))
			.sort();
		expect(writers).toEqual(["orchestrations/version-write.ts", "secrets/version-secret-move.ts"]);
	});
});

void bytesOf;
void documentWithUrl;
