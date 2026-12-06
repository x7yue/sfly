// 局部编辑读节点包的三条查询的形状：不连数据库，只看生成的语句和参数。
import { MAX_CANDIDATES, MAX_VERSIONS, VERSION_FETCH_CHARS } from "@sfly/orchestration";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import * as schema from "../src/db/schema.js";
import {
	buildPackageNamesQuery,
	buildVersionExistsQuery,
	buildVersionsQuery,
} from "../src/orchestrations/package-version-queries.js";
import { DEFAULT_PROJECT, PUBLIC_PROJECT } from "../src/projects/project-id.js";

const db = drizzle.mock({ schema });
const BOTH = [DEFAULT_PROJECT, PUBLIC_PROJECT];

const names = buildPackageNamesQuery(db, BOTH).toSQL();
const versions = buildVersionsQuery(db, BOTH, "pkg_a").toSQL();
const publicOnly = buildVersionsQuery(db, [PUBLIC_PROJECT], "pkg_a").toSQL();
const exists = buildVersionExistsQuery(db, BOTH, "pkg_a", "1.0.0").toSQL();

const last = (query: { params: unknown[] }) => query.params[query.params.length - 1];
/** 版本查询里每个括起来的分支（可以嵌一层括号，如 `left(...)`）。 */
const branches = versions.sql.match(/\(select [^()]*(?:\([^()]*\)[^()]*)*\)/gi) ?? [];
const count = (query: { params: unknown[] }, value: unknown) =>
	query.params.filter((param) => param === value).length;

describe("查询形状", () => {
	it("Q-1", () => {
		expect(names.sql).toMatch(/select distinct "name" from "node_packages"/i);
	});

	it("Q-2", () => {
		expect(names.sql).toMatch(/order by "node_packages"\."name"/i);
	});

	it("Q-3", () => {
		expect(names.sql.trim()).toMatch(/limit \$\d+$/i);
		expect(last(names)).toBe(MAX_CANDIDATES);
	});

	it("Q-4", () => {
		expect(branches).toHaveLength(BOTH.length);
		for (const branch of branches) {
			expect(branch).toMatch(/"node_packages"\."project_id" = \$\d+/i);
			expect(branch).toMatch(/"node_packages"\."name" = \$\d+/i);
		}
		expect(versions.sql).not.toMatch(/"project_id" in|"name" in/i);
	});

	it("Q-5", () => {
		for (const branch of branches) {
			expect(branch).toMatch(
				/order by "node_packages"\."published_at" desc nulls last, "node_packages"\."version" desc nulls last limit \$\d+\)?$/i,
			);
		}
		expect(versions.sql.trim()).toMatch(
			/\) order by published_at desc, version desc\s+limit \$\d+$/i,
		);
		expect(last(versions)).toBe(MAX_VERSIONS);
		expect(count(versions, MAX_VERSIONS)).toBe(BOTH.length + 1);
	});

	it("Q-6", () => {
		for (const branch of branches) expect(branch).toMatch(/left\("version", \$\d+\) as "version"/i);
		expect(count(versions, VERSION_FETCH_CHARS)).toBe(BOTH.length);
		expect(versions.sql.replace(/left\(/gi, "")).not.toMatch(/char_length|length\(/i);
	});

	it("Q-7", () => {
		for (const branch of branches) expect(branch).toMatch(/"session_id" is null/i);
	});

	it("Q-8", () => {
		expect(exists.sql).toMatch(
			/"node_packages"\."name" = \$\d+ and "node_packages"\."version" = \$\d+/i,
		);
		expect(exists.sql.trim()).toMatch(/limit \$\d+$/i);
		expect(last(exists)).toBe(1);
		expect(exists.sql).toMatch(/"session_id" is null/i);
	});

	it("Q-9", () => {
		expect(publicOnly.sql).not.toMatch(/union/i);
		expect(publicOnly.sql).toMatch(/"project_id" = \$\d+/i);
		expect(publicOnly.sql).toMatch(/left\("version", \$\d+\) as "version"/i);
		expect(publicOnly.sql.trim()).toMatch(/limit \$\d+$/i);
		expect(last(publicOnly)).toBe(MAX_VERSIONS);
		expect(publicOnly.sql).toMatch(/"session_id" is null/i);
	});
});
