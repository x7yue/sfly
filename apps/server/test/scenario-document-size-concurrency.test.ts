// 场景文档的大小上限（#1200）：放行在事务之前、锁外做，事务里只核对最新版本号。
// 这里用注入的钩子（放行之后、进事务之前改库）和手工事务造出各种交错，核对：复制不会把刚变大的源场景复制出去；
// 放行时看到的最新版本变了就重新放行；次数用完是 409；n ≤ L 的放行不读最新版本。上限用注入的小值。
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

describe("放行和并发写入", () => {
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
	/** 内容有标记的小文档（用来分辨复制出去的是哪一版）。 */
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
	/** 钩子：前 `times` 次放行之后，给场景写一个新版本（每次的文档由 `next` 给）。 */
	const bumpAfter = (id: string, purpose: string, times: number, next: (i: number) => unknown) => {
		let done = 0;
		probe.after = async (p) => {
			if (p !== purpose || done >= times) return;
			await storeVersion(cp, id, next(done++));
		};
	};
	const headDocument = async (id: string) =>
		(await api.getJson<{ document: unknown }>(`/orchestrations/${id}/head`)).document;

	describe("复制和并发写入交错", () => {
		it("a：复制读到小文档、放行之后源场景最新版本变大：重新放行，被拒，没有新场景", async () => {
			const id = await create("交错a", marked("S"));
			bumpAfter(id, "copy", 1, () => stored(H));
			const rows = await scenarioRows(cp);
			const over = await problem(await copy(id));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toContain("不能复制");
			expect(await scenarioRows(cp)).toBe(rows);
			expect(probe.of("clear").map((e) => [e.purpose, e.outcome, e.headNumber])).toEqual([
				["copy", "against_head", 1],
				["copy", "reject", 2],
			]);
		});

		it("b：别的事务锁着源场景行、写了变大的新版本还没提交：复制在行锁上等，提交之后被拒", async () => {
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
				// 复制已经放行（读到的是还没提交的变更之前的小版本），正在行锁上等。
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

		it("c：放行之后源场景换成另一个同样小的版本：重新读源场景，复制出去的是新的那一版", async () => {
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

		it("复制的放行记下读到的文档所属的最新版本号", async () => {
			const id = await create("交错d", marked("A"), marked("B"));
			const res = await copy(id);
			expect(res.status, await res.clone().text()).toBe(201);
			expect(probe.of("clear")).toEqual([
				{ kind: "clear", purpose: "copy", outcome: "against_head", headNumber: 2 },
			]);
			expect(await headDocument(((await res.json()) as { id: string }).id)).toEqual(marked("B"));
		});
	});

	describe("放行之后最新版本变了：重新放行，最多 3 次", () => {
		it("保存：最新版本缩小之后重新放行，按新的最新版本判断；仍然不小于新文档时放行通过", async () => {
			const n = L + 800;
			// 缩小：重新放行时最新版本比新文档小，被拒（允许的大小回到上限）。
			const shrunk = await create("缩小", stored(H));
			bumpAfter(shrunk, "save", 1, () => stored(300));
			const over = await problem(await save(shrunk, stored(n), 2));
			expect(over.status).toBe(400);
			expect(over.code).toBe("invalid_document");
			expect(over.message).toContain("拆成子流程");
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["reject", 2],
			]);
			probe.reset();
			// 对照：变成另一个仍然不小于新文档的版本，第 2 次放行通过，存成第 3 版。
			const kept = await create("仍然够大", stored(H));
			bumpAfter(kept, "save", 1, () => stored(L + 900));
			const ok = await save(kept, stored(n), 2);
			expect(ok.status, await ok.clone().text()).toBe(201);
			expect(probe.of("clear").map((e) => [e.outcome, e.headNumber])).toEqual([
				["against_head", 1],
				["against_head", 2],
			]);
		});

		it("恢复：每次放行之后最新版本都变，3 次之后 409 version_conflict，没有 details，没有新版本", async () => {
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
			// 只有钩子写的 3 个版本，恢复没有写。
			expect(await versionRows(cp, id)).toBe(5);
		});

		it("复制：n ≤ L 也核对，每次放行之后最新版本都变，3 次之后 409 version_conflict，没有 details，没有新场景", async () => {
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

	describe("n ≤ L 的放行不读最新版本", () => {
		it("保存、恢复：不读最新版本，凭证不核对，放行之后最新版本变了也不重来", async () => {
			const id = await create("小文档", marked("A"), marked("B"));
			// 保存：基线是钩子写出的那一版。
			bumpAfter(id, "save", 1, () => marked("C"));
			const saved = await save(id, marked("D"), 3);
			expect(saved.status, await saved.clone().text()).toBe(201);
			expect(probe.of("read_head")).toEqual([]);
			expect(probe.of("clear")).toEqual([{ kind: "clear", purpose: "save", outcome: "pass" }]);
			probe.reset();
			// 恢复：放行之后最新版本变了，照样通过。
			bumpAfter(id, "restore", 1, () => marked("E"));
			const restored = await restore(id, 1);
			expect(restored.status, await restored.clone().text()).toBe(201);
			expect(probe.of("read_head")).toEqual([]);
			expect(probe.of("clear")).toEqual([{ kind: "clear", purpose: "restore", outcome: "pass" }]);
		});
	});

	describe("读源场景只有一条语句", () => {
		it("场景的最新版本号和最新版本的文档出自同一条语句", async () => {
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

	it("被拒的请求不占事务", async () => {
		const id = await create("拒绝", stored(H));
		const res = await problem(await copy(id));
		expect(res.status).toBe(400);
		expect(probe.of("transaction")).toEqual([]);
		await withDb(cp, async () => {});
	});
});
