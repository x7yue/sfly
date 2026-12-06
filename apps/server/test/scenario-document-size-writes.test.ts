// 场景文档大小上限：复制、保存、恢复遇到并发写入。
import { OrchestrationDocument } from "@sfly/schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { readSource } from "../src/orchestrations/scenario-source.js";
import { ApiClient } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { publishPackage } from "./support/package-archive.js";
import {
	calibrate,
	documentWithUrl,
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
const H = L + 1500;

describe("并发写入", () => {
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
		probe.reset();
	});
	afterAll(async () => {
		await cp.close();
	});
	afterEach(() => {
		probe.reset();
	});

	const stored = (n: number) => OrchestrationDocument.parse(documentOfBytes(n));
	/** 带标记的文档，用来分辨复制出去的是哪一版。 */
	const marked = (mark: string) => OrchestrationDocument.parse(documentWithUrl(`标记-${mark}`));
	const create = async (name: string, ...documents: unknown[]) => {
		const id = await api.createOrchestration(name);
		for (const document of documents) await storeVersion(cp, id, document);
		return id;
	};
	const copy = (id: string, name = "副本") => api.post(`/orchestrations/${id}/copy`, { name });
	const save = (id: string, document: unknown, base: number) =>
		api.post(`/orchestrations/${id}/versions`, { base_version: base, document });
	const restore = (id: string, number: number) =>
		api.postEmpty(`/orchestrations/${id}/versions/${number}/restore`);
	/** 钩子：给场景写新版本，文档由 `next` 给。 */
	const bumpAfter = (id: string, purpose: string, times: number, next: (i: number) => unknown) => {
		let done = 0;
		probe.after = async (p) => {
			if (p !== purpose || done >= times) return;
			await storeVersion(cp, id, next(done++));
		};
	};
	const headDocument = async (id: string) =>
		(await api.getJson<{ document: unknown }>(`/orchestrations/${id}/head`)).document;

	describe("复制与并发写入", () => {
		it("复制被拒 1", async () => {
			const id = await create("交错a", marked("S"));
			bumpAfter(id, "copy", 1, () => stored(H));
			const rows = await scenarioRows(cp);
			const over = await problem(await copy(id));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toBe("场景文档超过大小上限，不能复制");
			expect(await scenarioRows(cp)).toBe(rows);
			expect(probe.of("clear").map((e) => [e.purpose, e.outcome, e.headNumber])).toEqual([
				["copy", "against_head", 1],
				["copy", "reject", 2],
			]);
		});

		it("复制被拒 2", async () => {
			const id = await create("交错b", marked("S"));
			const holder = new pg.Client({ connectionString: cp.database.url });
			await holder.connect();
			try {
				await holder.query("begin");
				await holder.query("select id from orchestrations where id = $1 for update", [id]);
				await holder.query(
					`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
					 values (gen_random_uuid(), $1, 2, $2, 'fixture', now())`,
					[id, JSON.stringify(stored(H))],
				);
				await holder.query("update orchestrations set head_version = 2 where id = $1", [id]);
				const rows = await scenarioRows(cp);
				const pending = copy(id);
				await eventually(async () => {
					const { rows: waiting } = await holder.query(
						"select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'",
						[cp.database.name],
					);
					expect(waiting.length).toBeGreaterThan(0);
				}, 10_000);
				await holder.query("commit");
				const over = await problem(await pending);
				expect(over.status).toBe(400);
				expect(over.code).toBe("invalid_document");
				expect(await scenarioRows(cp)).toBe(rows);
			} finally {
				await holder.query("rollback").catch(() => {});
				await holder.end();
			}
		});

		it("复制照常通过 1", async () => {
			const id = await create("交错c", marked("S"));
			bumpAfter(id, "copy", 1, () => marked("S2"));
			const res = await copy(id);
			expect(res.status, await res.clone().text()).toBe(201);
			const copied = ((await res.json()) as { id: string }).id;
			expect(await headDocument(copied)).toEqual(marked("S2"));
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["against_head", 2],
			]);
		});

		it("复制照常通过 2", async () => {
			const id = await create("交错d", marked("A"), marked("B"));
			const res = await copy(id);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(probe.of("clear")).toEqual([
				{ kind: "clear", purpose: "copy", outcome: "against_head", headNumber: 2 },
			]);
			expect(await headDocument(((await res.json()) as { id: string }).id)).toEqual(marked("B"));
		});
	});

	describe("版本冲突", () => {
		it("保存被拒、保存通过", async () => {
			const n = L + 800;
			const shrunk = await create("缩小", stored(H));
			bumpAfter(shrunk, "save", 1, () => stored(300));
			const over = await problem(await save(shrunk, stored(n), 2));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toBe("场景文档超过大小上限");
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["reject", 2],
			]);
			probe.reset();
			const kept = await create("仍然够大", stored(H));
			bumpAfter(kept, "save", 1, () => stored(L + 900));
			const ok = await save(kept, stored(n), 2);
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["against_head", 2],
			]);
		});

		it("恢复版本冲突", async () => {
			const id = await create("恢复耗尽", stored(L + 800), stored(H));
			bumpAfter(id, "restore", 99, () => stored(H));
			const res = await restore(id, 1);
			const body = await problem(res);
			expect(body.status).toBe(409);
			expect(body.code).toBe("version_conflict");
			expect(body.message).toBe("版本冲突");
			expect(body.details).toBeUndefined();
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 2],
				["against_head", 3],
				["against_head", 4],
			]);
			expect(await versionRows(cp, id)).toBe(5);
		});

		it("复制版本冲突", async () => {
			const id = await create("复制耗尽", marked("S"));
			bumpAfter(id, "copy", 99, (i) => marked(`S${i + 2}`));
			const rows = await scenarioRows(cp);
			const body = await problem(await copy(id));
			expect(body.status).toBe(409);
			expect(body.code).toBe("version_conflict");
			expect(body.message).toBe("版本冲突");
			expect(body.details).toBeUndefined();
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["against_head", 2],
				["against_head", 3],
			]);
			expect(await scenarioRows(cp)).toBe(rows);
		});
	});

	describe("照常通过", () => {
		it("保存、恢复照常通过", async () => {
			const id = await create("小文档", marked("A"), marked("B"));
			bumpAfter(id, "save", 1, () => marked("C"));
			const saved = await save(id, marked("D"), 3);
			expect(saved.status, await saved.clone().text()).toBe(201);
			expect(probe.of("read_head")).toEqual([]);
			expect(probe.of("clear")).toEqual([{ kind: "clear", purpose: "save", outcome: "pass" }]);
			probe.reset();
			bumpAfter(id, "restore", 1, () => marked("E"));
			const restored = await restore(id, 1);
			expect(restored.status, await restored.clone().text()).toBe(201);
			expect(probe.of("read_head")).toEqual([]);
			expect(probe.of("clear")).toEqual([{ kind: "clear", purpose: "restore", outcome: "pass" }]);
		});
	});

	describe("读源场景", () => {
		it("读源场景 1", async () => {
			const id = await create("一条语句", marked("A"), marked("B"));
			const opened = openDatabase(cp.database.url, () => {});
			try {
				const query = vi.spyOn(opened.pool, "query");
				const read = await readSource(opened.db, id);
				expect(query).toHaveBeenCalledTimes(1);
				expect(read?.scenario.headVersion).toBe(2);
				expect(read?.head?.number).toBe(2);
				expect(read?.head?.document).toEqual(marked("B"));
				const none = await readSource(opened.db, await api.createOrchestration("没有版本"));
				expect(none?.head).toBeUndefined();
				expect(none?.scenario.headVersion).toBe(0);
			} finally {
				await opened.close();
			}
		});
	});

	it("复制被拒 3", async () => {
		const id = await create("拒绝", stored(H));
		const res = await problem(await copy(id));
		expect(res.status).toBe(400);
		expect(probe.of("transaction")).toEqual([]);
		await withDb(cp, async () => {});
	});
});
