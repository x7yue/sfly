// 场景文档大小上限（#1200）：保存、检查、局部编辑、恢复、复制各入口。
import { OrchestrationDocument } from "@sfly/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { publishPackage } from "./support/package-archive.js";
import {
	bytesOf,
	calibrate,
	documentWithUrl,
	headBytes,
	paddedDocument,
	problem,
	SizeProbe,
	SMALL_LIMIT,
	scenarioRows,
	storeVersion,
	versionRows,
} from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const L = SMALL_LIMIT;

describe("场景文档的大小上限", () => {
	const probe = new SizeProbe(L);
	let cp: TestControlPlane;
	let api: ApiClient;
	let documentOfBytes: Awaited<ReturnType<typeof calibrate>>;

	beforeAll(async () => {
		cp = await startTestControlPlane({ scenarioSizeHooks: probe.hooks });
		api = new ApiClient(cp);
		await publishPackage(cp, "http", "1.0.0", {
			get: {
				outputs: ["body"],
				inputs: { properties: { url: { type: "string" } }, required: ["url"] },
			},
		});
		documentOfBytes = await calibrate(api);
	});
	afterAll(async () => {
		await cp.close();
	});
	afterEach(() => {
		probe.reset();
		vi.restoreAllMocks();
	});

	const save = async (id: string, document: unknown, base?: number) =>
		api.post(`/orchestrations/${id}/versions`, {
			base_version: base ?? (await api.headVersion(id)),
			document,
		});
	const check = async (id: string, document: unknown, base?: number) =>
		api.post(`/orchestrations/${id}/check`, { base_version: base, document });
	const edit = async (id: string, operations: unknown[]) =>
		api.post(`/orchestrations/${id}/edits`, {
			base_version: await api.headVersion(id),
			operations,
		});
	const bigNode = (pad: number) => ({
		op: "add_node",
		package: "http",
		node: "get",
		after: "pad",
		inputs: { url: "y".repeat(pad) },
	});

	describe("保存", () => {
		it("保存被拒 1", async () => {
			const id = await api.createOrchestration("保存1");
			const ok = await save(id, documentOfBytes(L));
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBe(L);

			const over = await problem(await save(id, documentOfBytes(L + 1)));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toBe("场景文档超过大小上限");
			expect(over.details).toEqual([
				{ code: "custom", path: ["body", "document"], message: over.message },
			]);
			expect(await versionRows(cp, id)).toBe(1);
			expect(await api.headVersion(id)).toBe(1);
		});

		it("保存被拒 2", async () => {
			const prefix = '好好😀"\n';
			const stored = (extra: number) =>
				OrchestrationDocument.parse(documentWithUrl(prefix + "z".repeat(extra)));
			const fill = L - bytesOf(stored(0));
			expect(bytesOf(stored(fill))).toBe(L);
			expect(bytesOf(stored(fill + 1))).toBe(L + 1);
			const id = await api.createOrchestration("保存2");
			const ok = await save(id, stored(fill));
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBe(L);
			expect((await save(id, stored(fill + 1))).status).toBe(400);
		});

		it("检查与保存结论一致", async () => {
			const id = await api.createOrchestration("检查");
			const saved = await problem(await save(id, documentOfBytes(L + 1)));
			const checked = await problem(await check(id, documentOfBytes(L + 1)));
			expect(checked).toEqual(saved);
			expect((await check(id, documentOfBytes(L))).status).toBe(200);
		});

		it("secret 参数写错时先报 secret_param_default", async () => {
			const id = await api.createOrchestration("先后");
			const document = documentOfBytes(L + 1);
			(document.nodes[0] as { params: unknown[] }).params = [
				{ name: "k", type: "string", secret: true, default: "明文" },
			];
			{
				const r = await problem(await save(id, document));
				expect(r.code, JSON.stringify(r)).toBe("secret_param_default");
			}
			expect((await problem(await check(id, document))).code).toBe("secret_param_default");
		});

		it("版本冲突", async () => {
			const id = await api.orchestrationWith(documentOfBytes(400), "冲突在先");
			const res = await save(id, documentOfBytes(L + 1), 0);
			expect((await problem(res)).code).toBe("version_conflict");
		});
	});

	describe("局部编辑", () => {
		it("局部编辑被拒", async () => {
			const id = await api.orchestrationWith(documentOfBytes(L - 200), "编辑超限");
			probe.reset();
			const parse = vi.spyOn(OrchestrationDocument, "safeParse");
			const over = await problem(await edit(id, [bigNode(400)]));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.details).toEqual([{ code: "custom", path: ["document"], message: over.message }]);
			expect(over.message).toBe("场景文档超过大小上限");
			expect(parse).not.toHaveBeenCalled();
			expect(await versionRows(cp, id)).toBe(1);
			expect(probe.of("transaction")).toEqual([]);
			const ok = await edit(id, [bigNode(10)]);
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(parse).toHaveBeenCalled();
		});

		it("检查编辑被拒", async () => {
			const id = await api.orchestrationWith(documentOfBytes(L - 200), "检查编辑");
			const res = await api.post(`/orchestrations/${id}/edits/check`, {
				base_version: 1,
				operations: [bigNode(400)],
			});
			const over = await problem(res);
			expect(over.code).toBe("invalid_document");
			expect(over.details).toEqual([{ code: "custom", path: ["document"], message: over.message }]);
		});
	});

	describe("恢复", () => {
		it("恢复被拒", async () => {
			const id = await api.createOrchestration("恢复");
			await storeVersion(cp, id, documentOfBytes(L + 500));
			expect((await save(id, documentOfBytes(300))).status).toBe(201);
			const res = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
			const over = await problem(res);
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toBe("场景文档超过大小上限");
			expect(over.details).toEqual([{ code: "custom", path: ["document"], message: over.message }]);
			expect(await versionRows(cp, id)).toBe(2);
			expect(await api.headVersion(id)).toBe(2);
		});

		it("恢复照常通过", async () => {
			const id = await api.orchestrationWith(documentOfBytes(L), "恢复小的");
			expect((await save(id, documentOfBytes(300))).status).toBe(201);
			const res = await api.postEmpty(`/orchestrations/${id}/versions/1/restore`);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBe(L);
		});
	});

	describe("复制", () => {
		it("复制被拒", async () => {
			const id = await api.createOrchestration("复制超限");
			await storeVersion(cp, id, documentOfBytes(L + 500));
			const before = await scenarioRows(cp);
			const res = await api.post(`/orchestrations/${id}/copy`, { name: "副本" });
			const over = await problem(res);
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toBe("场景文档超过大小上限，不能复制");
			expect(over.details).toEqual([{ code: "custom", path: ["document"], message: over.message }]);
			expect(await scenarioRows(cp)).toBe(before);
			expect(probe.of("transaction")).toEqual([]);
		});

		it("复制照常通过 1", async () => {
			const id = await api.orchestrationWith(documentOfBytes(L), "复制通过");
			const res = await api.post(`/orchestrations/${id}/copy`, { name: "副本通过" });
			expect(res.status, await res.clone().text()).toBe(201);
			const copy = ((await res.json()) as { id: string }).id;
			expect(await headBytes(api, copy)).toBe(L);
		});

		it("复制照常通过 2", async () => {
			const id = await api.createOrchestration("没有版本");
			const res = await api.post(`/orchestrations/${id}/copy`, { name: "副本空" });
			expect(res.status, await res.clone().text()).toBe(201);
			const copy = (await res.json()) as { id: string; head_version: number };
			expect(copy.head_version).toBe(0);
			expect(await versionRows(cp, copy.id)).toBe(0);
			expect(probe.of("clear")).toEqual([]);
			expect(probe.of("count")).toEqual([]);

			expect((await save(id, paddedDocument(10))).status).toBe(201);
			const withVersion = await api.post(`/orchestrations/${id}/copy`, { name: "副本有版本" });
			const second = (await withVersion.json()) as { id: string; head_version: number };
			expect(second.head_version).toBe(1);
			expect(await versionRows(cp, second.id)).toBe(1);
			expect(probe.of("clear").map((event) => event.purpose)).toEqual(["save", "copy"]);
		});
	});

	describe("副作用", () => {
		it("被拒的请求没有副作用", async () => {
			const id = await api.orchestrationWith(documentOfBytes(L - 300), "无副作用");
			const rows = await scenarioRows(cp);
			probe.reset();
			expect((await save(id, documentOfBytes(L + 1))).status).toBe(400);
			expect((await edit(id, [bigNode(600)])).status).toBe(400);
			expect(probe.of("transaction")).toEqual([]);
			expect(await versionRows(cp, id)).toBe(1);
			expect(await api.headVersion(id)).toBe(1);
			expect(await scenarioRows(cp)).toBe(rows);
		});
	});
});
