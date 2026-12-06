// 场景文档的大小上限（#1200）：升级前已经存在的超限文档。能读、能运行、能改小，不能变大；复制不了；启动时的搬迁不受限。
// 上限用注入的小值；存量直接写库造出来（保存接口不会放行）。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { OrchestrationDocument, type StoredOrchestrationDocument } from "@sfly/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { OrchestrationStore } from "../src/orchestrations/orchestration-store.js";
import { summarize } from "../src/pending-operations/summary.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration } from "./support/chains.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { rendered } from "./support/pending-ops-plane.js";
import {
	calibrate,
	headBytes,
	problem,
	SizeProbe,
	SMALL_LIMIT,
	scenarioRows,
	storeVersion,
	versionRows,
	withDb,
} from "./support/scenario-size.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const L = SMALL_LIMIT;
/** 存量最新版本的大小：比上限大一截。 */
const H = L + 1500;

describe("存量超限的场景文档", () => {
	const probe = new SizeProbe(L);
	let cp: TestControlPlane;
	let api: ApiClient;
	let documentOfBytes: Awaited<ReturnType<typeof calibrate>>;
	let agent: FakeAgent | undefined;

	beforeAll(async () => {
		cp = await startTestControlPlane({ scenarioSizeHooks: probe.hooks });
		api = new ApiClient(cp);
		await publishPackage(cp, "http", "1.0.0", {
			get: {
				outputs: ["body"],
				inputs: { properties: { url: { type: "string" } }, required: ["url"] },
			},
		});
		await publishPackage(cp, "stub", "1.0.0", { echo: ["out"] });
		documentOfBytes = await calibrate(api);
	});
	afterAll(async () => {
		await agent?.disconnect();
		await cp.close();
	});
	afterEach(() => {
		probe.reset();
	});

	/** 存下来是 `n` 字节的文档（按契约解析之后的形状，和保存接口存下来的一样）。 */
	const stored = (n: number) => OrchestrationDocument.parse(documentOfBytes(n));
	/** 新场景，最新版本是直接写库的 `n` 字节的文档。 */
	const scenarioWith = async (n: number, name = "存量") => {
		const id = await api.createOrchestration(name);
		await storeVersion(cp, id, stored(n));
		return id;
	};
	const save = async (id: string, document: unknown) =>
		api.post(`/orchestrations/${id}/versions`, {
			base_version: await api.headVersion(id),
			document,
		});
	const edit = async (id: string, operations: unknown[]) =>
		api.post(`/orchestrations/${id}/edits`, {
			base_version: await api.headVersion(id),
			operations,
		});
	const restore = (id: string, number: number) =>
		api.postEmpty(`/orchestrations/${id}/versions/${number}/restore`);
	const refused = async (res: Response) => {
		const body = await problem(res);
		expect(body.status).toBe(400);
		expect(body.code).toBe("invalid_document");
		expect(body.details).toEqual([
			expect.objectContaining({ code: "custom", message: body.message }),
		]);
		return body;
	};

	it("读、列表、运行、归档、改设置都照常", async () => {
		const id = await api.createOrchestration("存量运行");
		// 超限靠注释框的备注（不是节点的输入）：运行读的是历史版本，节点的输入很小。
		const big = {
			...orchestration(
				[[{ id: "entry", kind: "entry", params: [] }, echo("a", { text: "hi" })]],
				[],
			),
			annotations: [1, 2, 3, 4].map((i) => ({
				id: `annotation_${i}`,
				title: `框${i}`,
				note: "说".repeat(1900),
				nodes: [],
				subflows: [],
			})),
		};
		await storeVersion(cp, id, big);
		const bytes = Buffer.byteLength(JSON.stringify(big));
		expect(bytes).toBeGreaterThan(L);

		const head = await api.getJson<{ number: number; document: StoredOrchestrationDocument }>(
			`/orchestrations/${id}/head`,
		);
		expect(head.number).toBe(1);
		expect(Buffer.byteLength(JSON.stringify(head.document))).toBeGreaterThan(L);
		expect((await api.get(`/orchestrations/${id}/versions/1`)).status).toBe(200);
		expect((await api.get(`/orchestrations/${id}/versions`)).status).toBe(200);
		const list = await api.getJson<{ orchestrations: Array<{ id: string }> }>(
			"/projects/default/orchestrations",
		);
		expect(list.orchestrations.map((o) => o.id)).toContain(id);

		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const runId = await api.triggerOk(id);
		const assigned = await agent.nextAssign();
		await agent.succeed(assigned, { out: "ok" });
		await eventually(async () => expect((await api.run(runId)).status).toBe("success"));

		const rename = await api.patch(`/orchestrations/${id}`, { name: "存量改名" });
		expect(rename.status, await rename.clone().text()).toBe(200);
		expect((await api.postEmpty(`/orchestrations/${id}/archive`)).status).toBe(200);
		expect((await api.postEmpty(`/orchestrations/${id}/unarchive`)).status).toBe(200);
	});

	describe("保存", () => {
		it("n = h、n = h − 1 通过，n = h + 1 被拒；说明里是现在最新版本的精确大小", async () => {
			const id = await scenarioWith(H);
			const over = await refused(await save(id, stored(H + 1)));
			expect(over.message).toContain(`${L} 字节的上限`);
			expect(over.message).toContain(`现在最新版本 ${H} 字节`);
			expect(over.details).toEqual([
				{ code: "custom", path: ["body", "document"], message: over.message },
			]);
			expect((await save(id, stored(H))).status).toBe(201);
			expect((await save(id, stored(H - 1))).status).toBe(201);
			expect(await headBytes(api, id)).toBe(H - 1);
		});

		it("改小之后允许的大小跟着降：不能再回到原来的大小；改到上限以内后回到上限的规则", async () => {
			const id = await scenarioWith(H);
			// L < n < h：通过。
			expect((await save(id, stored(L + 100))).status).toBe(201);
			await refused(await save(id, stored(L + 200)));
			const again = await refused(await save(id, stored(H)));
			expect(again.message).toContain(`现在最新版本 ${L + 100} 字节`);
			// 改到上限以内：之后超过上限一个字节也不行。
			expect((await save(id, stored(L))).status).toBe(201);
			const plain = await refused(await save(id, stored(L + 1)));
			expect(plain.message).toContain("拆成子流程");
			expect(plain.message).not.toContain("现在最新版本");
		});

		it("检查和保存同一个结论", async () => {
			const id = await scenarioWith(H);
			const saved = await problem(await save(id, stored(H + 1)));
			const checked = await problem(
				await api.post(`/orchestrations/${id}/check`, { document: stored(H + 1) }),
			);
			expect(checked).toEqual(saved);
			const ok = await api.post(`/orchestrations/${id}/check`, { document: stored(H) });
			expect(ok.status).toBe(200);
		});
	});

	describe("局部编辑", () => {
		it("删节点、缩短一个字段通过；加一个节点使它变大被拒；改字段保持大小不增通过", async () => {
			const id = await scenarioWith(H);
			const grow = await refused(
				await edit(id, [
					{ op: "add_node", package: "http", node: "get", after: "pad", inputs: { url: "u" } },
				]),
			);
			expect(grow.details).toEqual([{ code: "custom", path: ["document"], message: grow.message }]);
			// 保持大小不增：把输入换成同样长度的另一个值。
			const same = "z".repeat(H - 400);
			const sameSize = await edit(id, [
				{ op: "set", node: "pad", field: "inputs.url", value: same },
			]);
			expect(sameSize.status, await sameSize.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBeLessThanOrEqual(H);
			const shorter = await edit(id, [
				{ op: "set", node: "pad", field: "inputs.url", value: "短" },
			]);
			expect(shorter.status, await shorter.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBeLessThan(L);
		});

		it("删掉节点：缩小，通过", async () => {
			const id = await scenarioWith(H);
			const res = await edit(id, [{ op: "remove_node", node: "pad" }]);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBeLessThan(L);
		});
	});

	describe("恢复", () => {
		it("恢复比最新版本小的旧版本通过；恢复比最新版本大又超过上限的被拒，库里没有新版本", async () => {
			const id = await api.createOrchestration("存量恢复");
			await storeVersion(cp, id, stored(L + 400));
			await storeVersion(cp, id, stored(H));
			const res = await restore(id, 1);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(await headBytes(api, id)).toBe(L + 400);
			// 现在最新版本是 L + 400：第 2 版（H）更大又超过上限。
			const over = await refused(await restore(id, 2));
			expect(over.message).toContain("不能恢复");
			expect(over.message).toContain(`上限 ${L + 400} 字节`);
			expect(await versionRows(cp, id)).toBe(3);
			expect(await api.headVersion(id)).toBe(3);
		});
	});

	describe("复制", () => {
		it("最新版本超过上限的场景复制不了，没有新场景；最新版本改小之后可以复制", async () => {
			const id = await scenarioWith(H);
			const rows = await scenarioRows(cp);
			const over = await refused(await api.post(`/orchestrations/${id}/copy`, { name: "副本" }));
			expect(over.message).toContain("不能复制");
			expect(await scenarioRows(cp)).toBe(rows);
			expect((await save(id, stored(L))).status).toBe(201);
			const ok = await api.post(`/orchestrations/${id}/copy`, { name: "副本" });
			expect(ok.status, await ok.clone().text()).toBe(201);
		});
	});

	it("启动时的搬迁不受上限：超限的版本里 secret 的默认值照样搬成项目密钥", async () => {
		const id = await api.createOrchestration("存量搬迁");
		const document = stored(H);
		(document.nodes[0] as { params: unknown[] }).params = [
			{
				name: "token",
				type: "string",
				secret: true,
				required: false,
				default: "fake-stored-default-7c1d",
			},
		];
		await storeVersion(cp, id, document);
		await cp.restart();
		const rows = await withDb(
			cp,
			async (client) =>
				(
					await client.query<{ document: StoredOrchestrationDocument }>(
						"select document from orchestration_versions where orchestration_id = $1",
						[id],
					)
				).rows,
		);
		const text = JSON.stringify(rows);
		expect(text).not.toContain("fake-stored-default-7c1d");
		expect(text).toContain("secret_ref");
		// 搬完之后文档的字节数变了也不影响读写。
		expect((await api.get(`/orchestrations/${id}/head`)).status).toBe(200);
	});

	describe("待批准操作的摘要", () => {
		let opened: ReturnType<typeof openDatabase>;
		beforeAll(() => {
			opened = openDatabase(cp.database.url, () => {});
		});
		afterAll(async () => {
			await opened?.close();
		});
		const summaryOf = async (
			route: string,
			id: string,
			params: Record<string, string>,
			body: unknown,
		) => {
			const summary = await summarize(
				{
					db: opened.db,
					orchestrations: new OrchestrationStore({
						db: opened.db,
						clock: cp.clock,
						sessions: cp.current.sessions,
						size: { limit: L },
					}),
				},
				{ route, params: { id, ...params }, body, sessionId: null },
			);
			if (summary === null) throw new Error("没有摘要");
			return rendered(summary);
		};

		it("保存、恢复一份超过允许大小的文档：摘要写「做不成」，不抛", async () => {
			const id = await scenarioWith(H, "摘要");
			const lines = await summaryOf(
				"POST /orchestrations/:id/versions",
				id,
				{},
				{
					base_version: 1,
					document: stored(H + 1),
				},
			);
			expect(lines).toContain("按现在的版本这个请求做不成：文档不合法");
			// 恢复：先写一个小版本，然后恢复第 1 版（H，比现在大又超过上限）。
			await save(id, stored(300));
			const restored = await summaryOf(
				"POST /orchestrations/:id/versions/:number/restore",
				id,
				{ number: "1" },
				{ base_version: 2 },
			);
			expect(restored).toContain("按现在的版本这个请求做不成：文档不合法");
		});
	});
});
