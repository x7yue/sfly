// 读到的历史文档（升级前保存、按现在的规则解析不了的版本）：缺的默认字段补上，不认识的字段和已有的值原样保留；
// 接口返回的原始 JSON、复制和恢复写进库里的新行都是这样；已保存的旧行一个字节都不动。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REMOVED_NODE_KIND_NAMES, StoredOrchestrationDocumentView } from "@sfly/schema";
import Ajv2020 from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repoRoot } from "./support/agent-binary.js";
import { ApiClient } from "./support/api-client.js";
import { storedDocument } from "./support/stored-document.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const REMOVED = REMOVED_NODE_KIND_NAMES[0];

/** 一份历史文档：库里的样子（raw）和补缺之后应有的样子（filled）。 */
interface Historical {
	name: string;
	raw: Record<string, unknown>;
	filled: Record<string, unknown>;
}

const HISTORICAL: Historical[] = [
	{
		name: "缺顶层字段，带不认识的顶层字段",
		raw: {
			legacy_field: { a: 1, list: [1, "x"] },
			nodes: [{ id: "entry", kind: "entry", note: "  备注  ", position: { x: 1, y: 2 } }],
		},
		filled: {
			legacy_field: { a: 1, list: [1, "x"] },
			nodes: [
				{ id: "entry", kind: "entry", note: "  备注  ", position: { x: 1, y: 2 }, params: [] },
			],
			edges: [],
			packages: {},
			annotations: [],
		},
	},
	{
		name: "顶层字段齐全，节点上有不认识的字段",
		raw: {
			nodes: [{ id: "entry", kind: "entry", params: [], legacy_node: 7 }],
			edges: [],
			packages: {},
			annotations: [],
		},
		filled: {
			nodes: [{ id: "entry", kind: "entry", params: [], legacy_node: 7 }],
			edges: [],
			packages: {},
			annotations: [],
		},
	},
	{
		name: "每种节点缺默认字段，参数声明和注释框也缺",
		raw: {
			legacy_field: true,
			nodes: [
				{
					id: "entry",
					kind: "entry",
					legacy_node: "keep",
					params: [
						{ name: "n", type: "number", legacy_param: 1 },
						{ name: "s", type: "string", secret: true, description: "  说明  " },
					],
				},
				{ id: "sub", kind: "subflow_entry", name: "清理" },
				{ id: "go", kind: "async" },
				{ id: "stop", kind: "stop_subflow", subflow: "sub" },
				{ id: "pkg", kind: "package", package: "std", node: "http_get", note: "  带空格  " },
			],
			annotations: [{ id: "a1", title: "  标题  ", legacy_note: 1 }],
		},
		filled: {
			legacy_field: true,
			nodes: [
				{
					id: "entry",
					kind: "entry",
					legacy_node: "keep",
					params: [
						{ name: "n", type: "number", legacy_param: 1, required: false, secret: false },
						{ name: "s", type: "string", secret: true, description: "  说明  ", required: false },
					],
				},
				{ id: "sub", kind: "subflow_entry", name: "清理", params: [] },
				{ id: "go", kind: "async", params: {} },
				{ id: "stop", kind: "stop_subflow", subflow: "sub", always: false },
				{
					id: "pkg",
					kind: "package",
					package: "std",
					node: "http_get",
					note: "  带空格  ",
					always: false,
					inputs: {},
				},
			],
			edges: [],
			packages: {},
			annotations: [{ id: "a1", title: "  标题  ", legacy_note: 1, nodes: [], subflows: [] }],
		},
	},
	{
		name: "已移除种类的节点带着旧配置",
		raw: {
			legacy_field: 1,
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "old", kind: REMOVED, legacy_cfg: 42, position: { x: 3, y: 4 } },
			],
		},
		filled: {
			legacy_field: 1,
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: "old", kind: REMOVED, legacy_cfg: 42, position: { x: 3, y: 4 } },
			],
			edges: [],
			packages: {},
			annotations: [],
		},
	},
];

/** 值不满足现在规则的文档（入口参数名不合法）：读得出来，补上缺的默认字段，但过不了响应视图。 */
const INVALID_VALUE = {
	raw: {
		nodes: [{ id: "entry", kind: "entry", params: [{ name: "1 bad name", type: "string" }] }],
	},
	filled: {
		nodes: [
			{
				id: "entry",
				kind: "entry",
				params: [{ name: "1 bad name", type: "string", required: false, secret: false }],
			},
		],
		edges: [],
		packages: {},
		annotations: [],
	},
};

describe("读到的历史文档", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let ajv: Ajv2020;
	let routes: { routes: { method: string; path: string; response?: Record<string, unknown> }[] };

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		ajv = new Ajv2020({ strict: false, validateFormats: false });
		routes = JSON.parse(
			await readFile(join(repoRoot, "sdk/python/src/sfly/schemas/routes.json"), "utf8"),
		);
	}, 120_000);

	afterAll(async () => {
		await cp?.close();
	});

	/** 直接在库里把版本的文档换成历史的样子（接口不会保存这样的文档）。 */
	async function setRaw(id: string, number: number, document: unknown): Promise<void> {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			const res = await client.query(
				"update orchestration_versions set document = $3::jsonb where orchestration_id = $1 and number = $2",
				[id, number, JSON.stringify(document)],
			);
			expect(res.rowCount).toBe(1);
		} finally {
			await client.end();
		}
	}

	/** 造一个场景：两个版本，库里都换成历史的样子。 */
	async function seed(name: string, raw: unknown): Promise<string> {
		const id = await api.createOrchestration(name);
		await api.saveVersion(id, { nodes: [{ id: "entry", kind: "entry", params: [] }] });
		await api.saveVersion(id, { nodes: [{ id: "entry", kind: "entry", params: [] }] });
		await setRaw(id, 1, raw);
		await setRaw(id, 2, raw);
		return id;
	}

	/** 取响应的原始 JSON 文本再解析，不经过任何解析响应的辅助。 */
	async function rawGet(path: string): Promise<{ status: number; body: { document: unknown } }> {
		const res = await cp.fetch(path);
		return { status: res.status, body: JSON.parse(await res.text()) };
	}

	const rowsOf = (id: string, numbers: number[]) =>
		Promise.all(numbers.map((n) => storedDocument(cp, id, n)));

	function acceptedByManifest(path: string, body: unknown): boolean {
		const route = routes.routes.find((r) => r.method === "GET" && r.path === path);
		if (!route?.response) throw new Error(`清单里没有 ${path}`);
		return ajv.compile(route.response)(body) as boolean;
	}

	for (const { name, raw, filled } of HISTORICAL) {
		describe(name, () => {
			it("读最新版本和历史版本：原始 JSON 里缺的字段补上，不认识的字段和已有的值原样", async () => {
				const id = await seed(`读 ${name}`, raw);
				const head = await rawGet(`/orchestrations/${id}/head`);
				expect(head.status).toBe(200);
				expect(head.body.document).toStrictEqual(filled);
				for (const n of [1, 2]) {
					const version = await rawGet(`/orchestrations/${id}/versions/${n}`);
					expect(version.status).toBe(200);
					expect(version.body.document).toStrictEqual(filled);
				}
				// 库里的行没有因为读而改变。
				expect(await rowsOf(id, [1, 2])).toStrictEqual([raw, raw]);
			});

			it("响应视图和随 SDK 打包的清单接受这份响应", async () => {
				const id = await seed(`接受 ${name}`, raw);
				const head = await rawGet(`/orchestrations/${id}/head`);
				expect(StoredOrchestrationDocumentView.safeParse(head.body.document).success).toBe(true);
				expect(acceptedByManifest("/orchestrations/:id/head", head.body)).toBe(true);
				const version = await rawGet(`/orchestrations/${id}/versions/1`);
				expect(StoredOrchestrationDocumentView.safeParse(version.body.document).success).toBe(true);
				expect(acceptedByManifest("/orchestrations/:id/versions/:number", version.body)).toBe(true);
			});

			it("复制：库里新行（直接查库）已补缺，旧行不变，再读新场景也一致", async () => {
				const id = await seed(`复制 ${name}`, raw);
				const before = await rowsOf(id, [1, 2]);
				expect(before).toStrictEqual([raw, raw]);
				const res = await api.post(`/orchestrations/${id}/copy`, { name: `副本 ${name}` });
				expect(res.status, await res.clone().text()).toBe(201);
				const { id: copy } = JSON.parse(await res.text()) as { id: string };
				expect(await rowsOf(id, [1, 2])).toStrictEqual(before);
				expect(await storedDocument(cp, copy, 1)).toStrictEqual(filled);
				const head = await rawGet(`/orchestrations/${copy}/head`);
				expect(head.body.document).toStrictEqual(filled);
			});

			it("恢复：库里新行（直接查库）已补缺，旧行不变，再读新版本也一致", async () => {
				const id = await seed(`恢复 ${name}`, raw);
				const before = await rowsOf(id, [1, 2]);
				const res = await cp.fetch(`/orchestrations/${id}/versions/1/restore`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				});
				expect(res.status, await res.clone().text()).toBe(201);
				const saved = JSON.parse(await res.text()) as { number: number };
				expect(saved.number).toBe(3);
				expect(await rowsOf(id, [1, 2])).toStrictEqual(before);
				expect(await storedDocument(cp, id, 3)).toStrictEqual(filled);
				const version = await rawGet(`/orchestrations/${id}/versions/3`);
				expect(version.body.document).toStrictEqual(filled);
			});
		});
	}

	describe("值不满足现在规则的文档", () => {
		it("读接口照常返回，参数名原样，缺的默认字段补上；响应视图不要求接受它", async () => {
			const id = await seed("非法值", INVALID_VALUE.raw);
			const head = await rawGet(`/orchestrations/${id}/head`);
			expect(head.status).toBe(200);
			expect(head.body.document).toStrictEqual(INVALID_VALUE.filled);
			const version = await rawGet(`/orchestrations/${id}/versions/1`);
			expect(version.status).toBe(200);
			expect(version.body.document).toStrictEqual(INVALID_VALUE.filled);
			// 已知：这类文档过不了响应视图，和补缺之前一致；不为它放宽视图。
			expect(StoredOrchestrationDocumentView.safeParse(head.body.document).success).toBe(false);
			expect(await rowsOf(id, [1, 2])).toStrictEqual([INVALID_VALUE.raw, INVALID_VALUE.raw]);
		});
	});
});
