// 迁移 0052（#436 CODE-11，ADR 0016）：存量场景版本里没有名称字段的子流程入口，名称填成它的节点 ID（之前读取时
// 就拿节点 ID 当名称，所以显示和回填之前一样）；填了名称的（包括空名称）不动，没有缺名称的版本整份不重写。
// 再执行一遍不出错、结果和执行一遍一样。
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, openDatabase } from "../src/db/database.js";
import { migrationsCopy } from "./support/migrations.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const AT = "2026-01-01T00:00:00Z";
/** 加这条迁移之前的最后一个迁移（0051）。 */
const LAST_BEFORE = 51;
const MIGRATION = join(defaultMigrationsDir, "0052_subflow_names.sql");

type Doc = { nodes: Array<Record<string, unknown>> } & Record<string, unknown>;

const subflow = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	kind: "subflow_entry",
	params: [],
	...extra,
});
const echo = (id: string) => ({ id, kind: "package", package: "stub", node: "echo", inputs: {} });

/**
 * 第 i 个版本：五种轮着来。没有子流程；一个缺名称的子流程；一个有名称的；缺名称的和空名称的各一个，后面接停止子流程
 * （按名称选，旧版本里选的就是节点 ID）；缺名称的子流程带着位置、备注、参数。
 */
function generated(i: number): Doc {
	const entry = { id: "entry", kind: "entry", params: [] };
	const nodes: Array<Record<string, unknown>> = (() => {
		switch (i % 5) {
			case 0:
				return [entry, echo(`a${i}`)];
			case 1:
				return [entry, { id: "go", kind: "async", params: {} }, subflow(`sf${i}`), echo("x")];
			case 2:
				return [entry, subflow("watch", { name: "监控" }), echo("x")];
			case 3:
				return [
					entry,
					subflow("old"),
					echo("x"),
					subflow("blank", { name: "" }),
					{ id: "halt", kind: "stop_subflow", subflow: "old", always: false },
				];
			default:
				return [
					entry,
					subflow(`kept${i}`, {
						position: { x: i, y: 2 * i },
						note: `第 ${i} 个`,
						params: [{ name: "host", type: "string" }],
					}),
					echo("y"),
				];
		}
	})();
	return { default_agent: "agent-a", nodes, edges: [], packages: {}, annotations: [] };
}

/** 迁移之后应有的文档：缺名称的子流程入口名称是它的节点 ID，别的原样。 */
const backfilled = (doc: Doc): Doc => ({
	...doc,
	nodes: doc.nodes.map((n) =>
		n.kind === "subflow_entry" && !("name" in n) ? { ...n, name: n.id } : n,
	),
});

describe("迁移：子流程名称回填（#436）", () => {
	let testDb: TestDatabase;
	let before: string;
	beforeEach(async () => {
		testDb = await createTestDatabase();
		before = await migrationsCopy({ upTo: LAST_BEFORE });
	});
	afterEach(async () => {
		await testDb.drop();
		await rm(before, { recursive: true, force: true });
	});

	/** 在只到 0051 的库上写入 `count` 个生成的版本（同一个场景），返回版本 ID → 写入的文档。 */
	async function seed(count: number): Promise<Map<string, Doc>> {
		const old = openDatabase(testDb.url, () => {}, before);
		await old.migrate();
		const scenario = randomUUID();
		await old.pool.query(
			"insert into orchestrations (id, name, project_id, head_version, created_at) values ($1, '场景', 'default', $2, $3)",
			[scenario, count, AT],
		);
		const docs = new Map<string, Doc>();
		const rows = Array.from({ length: count }, (_, i) => {
			const id = randomUUID();
			const document = generated(i);
			docs.set(id, document);
			return { id, number: i + 1, document };
		});
		await old.pool.query(
			`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
			select (r->>'id')::uuid, $1, (r->>'number')::int, r->'document', '测试', $2
			from jsonb_array_elements($3::jsonb) as r`,
			[scenario, AT, JSON.stringify(rows)],
		);
		await old.close();
		return docs;
	}

	it("几千个生成的版本：缺名称的子流程填成节点 ID，有名称的（包括空名称）和别的字段不动，节点顺序不变；没有缺名称的版本不重写", async () => {
		const docs = await seed(5000);
		const current = openDatabase(testDb.url, () => {}, defaultMigrationsDir);
		await current.migrate();
		const { rows } = await current.pool.query<{ id: string; document: Doc; xmin: string }>(
			"select id, document, xmin::text from orchestration_versions",
		);
		const { rows: tx } = await current.pool.query<{ xmin: string }>(
			"select xmin::text from orchestration_versions where document->'nodes'->1->>'id' like 'a%' limit 1",
		);
		await current.close();

		expect(rows).toHaveLength(5000);
		for (const row of rows)
			expect(row.document, row.id).toEqual(backfilled(docs.get(row.id) as Doc));
		// 没有缺名称的版本（没有子流程的、子流程都有名称的）不重写：还是写入时那个事务的行版本。
		const untouched = rows.filter((r) => {
			const doc = docs.get(r.id) as Doc;
			return !doc.nodes.some((n) => n.kind === "subflow_entry" && !("name" in n));
		});
		expect(untouched).toHaveLength(2000);
		expect(new Set(untouched.map((r) => r.xmin))).toEqual(new Set(tx.map((r) => r.xmin)));
		const rewritten = rows.filter((r) => !untouched.includes(r));
		expect(rewritten.every((r) => r.xmin !== tx[0]?.xmin)).toBe(true);
	});

	it("执行两遍和执行一遍一样：第二遍没有要改的行，文档逐字节相同", async () => {
		await seed(500);
		const current = openDatabase(testDb.url, () => {}, defaultMigrationsDir);
		await current.migrate();
		const snapshot = async () =>
			(
				await current.pool.query<{ id: string; document: string }>(
					"select id, document::text as document from orchestration_versions order by id",
				)
			).rows;
		const once = await snapshot();
		const again = await current.pool.query(await readFile(MIGRATION, "utf8"));
		const twice = await snapshot();
		await current.close();

		expect(again.rowCount).toBe(0);
		expect(twice).toEqual(once);
		expect(once.some((r) => r.document.includes('"name": "old"'))).toBe(true);
	});
});
