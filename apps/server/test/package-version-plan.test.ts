// 列出某个包可供选择的版本的查询，在真库里的检查。
import { MAX_VERSIONS } from "@sfly/orchestration";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import * as schema from "../src/db/schema.js";
import { buildVersionsQuery } from "../src/orchestrations/package-version-queries.js";
import { DEFAULT_PROJECT, PUBLIC_PROJECT } from "../src/projects/project-id.js";
import { explainPlan, inlineParams, planFailures } from "./support/query-plan.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const INDEX = "node_packages_published";
const BOTH = [DEFAULT_PROJECT, PUBLIC_PROJECT];

let testDb: TestDatabase;
let database: Database;

const query = (sql: string, params: unknown[] = []) => database.pool.query(sql, params);

beforeAll(async () => {
	testDb = await createTestDatabase("sfly_plan");
	database = openDatabase(testDb.url, () => {});
	await database.migrate();
	// 迁移里的 `node_packages_published` 还带着「只算正式版本」的条件（`session_id is null`），
	// 会话构建删掉之后它要重建成不带条件的；这里按重建之后的定义建，查询计划的检查跟着它走。
	await query(`drop index ${INDEX}`);
	await query(
		`create index ${INDEX} on node_packages (project_id, name, published_at desc nulls last, version desc nulls last)`,
	);
	const columns = `(name, version, project_id, published_at, metadata, file_path, sha256, size)`;
	const fixed = `'{"nodes":[]}'::jsonb, 'f', 's', 0`;
	// 同一个包有大量版本，另有其他数据。
	await query(
		`insert into node_packages ${columns}
		 select 'pkg_a', '1.' || i, $1, now() - (i || ' minutes')::interval, ${fixed} from generate_series(1, 5000) i`,
		[DEFAULT_PROJECT],
	);
	await query(
		`insert into node_packages ${columns}
		 select 'pkg_a', '2.' || i, $1, now() - ((i * 2) || ' minutes')::interval, ${fixed} from generate_series(1, 3000) i`,
		[PUBLIC_PROJECT],
	);
	await query(
		`insert into node_packages ${columns}
		 select 'pkg_' || (i % 2000 + 10), '1.' || i, case when i % 2 = 0 then $1 else $2 end, now() - (i || ' minutes')::interval, ${fixed} from generate_series(1, 40000) i`,
		[DEFAULT_PROJECT, PUBLIC_PROJECT],
	);
	await query("analyze node_packages");
}, 120_000);

afterAll(async () => {
	await database?.close();
	await testDb?.drop();
});

const db = drizzle.mock({ schema });
const versionsSql = () => inlineParams(buildVersionsQuery(db, BOTH, "pkg_a").toSQL());

/** 临时换一种索引定义执行 `run`，之后恢复迁移里的索引。 */
async function withIndex<T>(definition: string | null, run: () => Promise<T>): Promise<T> {
	const original = (await query("select indexdef from pg_indexes where indexname = $1", [INDEX]))
		.rows[0]?.indexdef as string;
	await query(`drop index ${INDEX}`);
	try {
		if (definition !== null) await query(definition);
		await query("analyze node_packages");
		return await run();
	} finally {
		await query(`drop index if exists ${INDEX}`);
		await query(original);
		await query("analyze node_packages");
	}
}

const failuresOf = async (sql: string) =>
	planFailures(await explainPlan(database.pool, sql), INDEX, MAX_VERSIONS);
const codes = (fails: string[]) => new Set(fails.map((f) => f.split("：")[0]));

const singleIn = () =>
	`select left("version", 129) as "version" from "node_packages" where ("node_packages"."project_id" in ('${DEFAULT_PROJECT}', '${PUBLIC_PROJECT}') and "node_packages"."name" = 'pkg_a') order by "node_packages"."published_at" desc nulls last, "node_packages"."version" desc nulls last limit ${MAX_VERSIONS}`;

describe("版本窗口的执行计划", () => {
	const good = async () =>
		planFailures(await explainPlan(database.pool, versionsSql()), INDEX, MAX_VERSIONS);

	it("E1", async () => {
		expect((await good()).filter((f) => f.startsWith("E1"))).toEqual([]);
	});

	it("E2", async () => {
		expect((await good()).filter((f) => f.startsWith("E2"))).toEqual([]);
	});

	it("E3", async () => {
		expect((await good()).filter((f) => f.startsWith("E3"))).toEqual([]);
	});

	it("E4", async () => {
		expect((await good()).filter((f) => f.startsWith("E4"))).toEqual([]);
	});

	it("E5", async () => {
		expect((await good()).filter((f) => f.startsWith("E5"))).toEqual([]);
	});

	it("E6", async () => {
		const plan = await explainPlan(database.pool, versionsSql());
		const scans: number[] = [];
		const visit = (node: typeof plan) => {
			if (/^Index (Only )?Scan$/.test(node["Node Type"])) scans.push(node["Actual Rows"]);
			for (const child of node.Plans ?? []) visit(child);
		};
		visit(plan);
		expect(scans).toHaveLength(BOTH.length);
		for (const rows of scans) expect(rows).toBeLessThanOrEqual(MAX_VERSIONS);
	});

	it("R2", async () => {
		const fails = await withIndex(null, () => failuresOf(versionsSql()));
		expect(codes(fails)).toContain("E1");
		expect(codes(fails)).toContain("E4");
	});

	it("R4", async () => {
		const fails = await failuresOf(singleIn());
		expect(codes(fails)).toContain("E1");
		expect(codes(fails)).toContain("E5");
	});

	it("R5", async () => {
		const fails = await failuresOf(versionsSql().replaceAll(" desc nulls last", " desc"));
		expect(codes(fails)).toContain("E1");
		expect(codes(fails)).toContain("E5");
	});
});
