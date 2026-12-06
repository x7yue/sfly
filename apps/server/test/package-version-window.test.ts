// 局部编辑列出的某个包的版本。
import { compareReleases, MAX_VERSIONS, packageKey } from "@sfly/orchestration";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { buildVersionExistsQuery } from "../src/orchestrations/package-version-queries.js";
import { editContext } from "../src/orchestrations/scenario-edits.js";
import { DEFAULT_PROJECT, PUBLIC_PROJECT } from "../src/projects/project-id.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const LONGEST = 128;
const BOTH = [DEFAULT_PROJECT, PUBLIC_PROJECT];
const PACKAGE = "pkg_w";
/** 本项目里的一批版本，其中几个版本号很长。 */
const LONG_AT = new Set([7, 120, 190, 450]);
const longVersion = (i: number) => `1.${i}${"z".repeat(200)}`;
const ownVersion = (i: number) => (LONG_AT.has(i) ? longVersion(i) : `1.${i}`);

let testDb: TestDatabase;
let database: Database;

const query = (sql: string, params: unknown[] = []) => database.pool.query(sql, params);

/** 和库里的数据对应的期望版本。 */
function expectedVersions(): string[] {
	const rows = [
		...Array.from({ length: 500 }, (_, k) => ({ version: ownVersion(k + 1), age: (k + 1) * 60 })),
		...Array.from({ length: 5 }, (_, k) => ({ version: `3.${k + 1}`, age: k + 1 })),
	];
	return rows
		.sort((a, b) => a.age - b.age)
		.slice(0, MAX_VERSIONS)
		.map((row) => row.version)
		.filter((version) => version.length <= LONGEST)
		.sort((a, b) => compareReleases(b, a));
}

beforeAll(async () => {
	testDb = await createTestDatabase("sfly_window");
	database = openDatabase(testDb.url, () => {});
	await database.migrate();
	const session = crypto.randomUUID();
	await query(
		`insert into sessions (id, project_id, title, status, created_by, created_at, last_activity_at)
		 values ($1, $2, 't', 'idle', 'u', now(), now())`,
		[session, DEFAULT_PROJECT],
	);
	const columns = `(name, version, project_id, session_id, published_at, metadata, file_path, sha256, size)`;
	const fixed = `'{"nodes":[]}'::jsonb, 'f', 's', 0`;
	await query(
		`insert into node_packages ${columns}
		 select $1, case when i = any($2::int[]) then '1.' || i || repeat('z', 200) else '1.' || i end, $3, null,
		        now() - (i || ' minutes')::interval, ${fixed}
		 from generate_series(1, 500) i`,
		[PACKAGE, [...LONG_AT], DEFAULT_PROJECT],
	);
	await query(
		`insert into node_packages ${columns}
		 select $1, '3.' || i, $2, null, now() - (i || ' seconds')::interval, ${fixed} from generate_series(1, 5) i`,
		[PACKAGE, PUBLIC_PROJECT],
	);
	await query(`insert into node_packages ${columns} values ($1, 'sb-1', $2, $3, now(), ${fixed})`, [
		PACKAGE,
		DEFAULT_PROJECT,
		session,
	]);
	await query("analyze node_packages");
}, 120_000);

afterAll(async () => {
	await database?.close();
	await testDb?.drop();
});

const document = (packages: Record<string, string>) =>
	({
		nodes: [{ id: "entry", kind: "entry", params: [] }],
		edges: [],
		packages,
	}) as never;
const adding = [{ op: "add_node", package: PACKAGE, node: "n" }] as never;
const contextOf = (packages: Record<string, string> = {}, operations = adding) =>
	editContext(database.db, DEFAULT_PROJECT, document(packages), operations, null);

describe("版本很多的包", () => {
	it("W-1", async () => {
		const context = await contextOf();
		const versions = context.publishedVersions(PACKAGE);
		expect(versions.length).toBeLessThanOrEqual(MAX_VERSIONS);
		expect(versions).toEqual(expectedVersions());
	});

	it("W-2", async () => {
		const versions = (await contextOf()).publishedVersions(PACKAGE);
		expect(versions.every((version) => version.length <= LONGEST)).toBe(true);
		expect(versions).not.toContain(longVersion(7));
	});

	it("W-3", async () => {
		const versions = [...(await contextOf()).publishedVersions(PACKAGE)];
		expect(versions).toEqual([...versions].sort((a, b) => compareReleases(b, a)));
	});

	it("W-4", async () => {
		const context = await contextOf();
		expect(context.defaultVersion(PACKAGE)).toBe("3.5");
	});

	it("W-5", async () => {
		const context = await contextOf({ [PACKAGE]: "1.400" });
		expect(context.publishedVersions(PACKAGE)).not.toContain("1.400");
		expect(context.catalog.get(packageKey(PACKAGE, "1.400"))).toEqual([]);
	});

	it("W-6", async () => {
		const old = (version: string) =>
			buildVersionExistsQuery(database.db, BOTH, PACKAGE, version).then((rows) => rows.length);
		expect(await old("1.400")).toBe(1);
		expect(await old(longVersion(450))).toBe(1);
		expect(await old("1.9999")).toBe(0);
		expect(await old("sb-1")).toBe(0);
	});

	it("W-7", async () => {
		const context = await contextOf({ [PACKAGE]: longVersion(450) });
		expect(context.catalog.get(packageKey(PACKAGE, longVersion(450)))).toEqual([]);
		const missing = await contextOf({ [PACKAGE]: "1.9999" });
		expect(missing.catalog.get(packageKey(PACKAGE, "1.9999"))).toBeNull();
	});

	it("W-8", async () => {
		const context = await contextOf();
		expect(context.packageNames).toContain(PACKAGE);
		expect(context.publishedVersions(PACKAGE)).not.toContain("sb-1");
	});
});
