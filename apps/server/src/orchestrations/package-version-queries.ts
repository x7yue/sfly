import { MAX_CANDIDATES, MAX_VERSIONS, VERSION_FETCH_CHARS } from "@sfly/orchestration";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/database.js";
import { nodePackages } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/**
 * 局部编辑读节点包的三条查询：包名、一个包的版本、某个版本是否已发布。都只看正式版本（`session_id is null`）和这个场景读得到的项目。
 * 构造函数收 `db`，所以不连接数据库也能 `toSQL()` 看到语句（`drizzle.mock()`）。
 */

// 和 `node_packages_published` 索引同一个顺序（drizzle 的 `.desc()` 在迁移里是 `DESC NULLS LAST`）。
const newestFirst = [
	sql`${nodePackages.publishedAt} desc nulls last`,
	sql`${nodePackages.version} desc nulls last`,
];

/** 已发布的包名（去重、按名字排）。 */
export const buildPackageNamesQuery = (db: Db | Tx, projects: readonly ProjectId[]) =>
	db
		.selectDistinct({ name: nodePackages.name })
		.from(nodePackages)
		.where(and(inArray(nodePackages.projectId, [...projects]), isNull(nodePackages.sessionId)))
		.orderBy(nodePackages.name)
		.limit(MAX_CANDIDATES);

const versionsIn = (db: Db | Tx, project: ProjectId, name: string) =>
	db
		.select({
			version: sql<string>`left(${nodePackages.version}, ${VERSION_FETCH_CHARS})`.as("version"),
			publishedAt: nodePackages.publishedAt,
		})
		.from(nodePackages)
		.where(
			and(
				eq(nodePackages.projectId, project),
				isNull(nodePackages.sessionId),
				eq(nodePackages.name, name),
			),
		)
		.orderBy(...newestFirst)
		.limit(MAX_VERSIONS);

/** 一个包最近发布的版本：每个项目一个分支，合在一起再取最近的。 */
export function buildVersionsQuery(db: Db | Tx, projects: readonly ProjectId[], name: string) {
	const [first, second, ...rest] = projects.map((project) => versionsIn(db, project, name));
	if (first === undefined) throw new Error("没有可读的项目");
	if (second === undefined) return first;
	return unionAll(first, second, ...rest)
		.orderBy(desc(sql`published_at`), desc(sql`version`))
		.limit(MAX_VERSIONS);
}

/** 某个版本是否已发布。 */
export const buildVersionExistsQuery = (
	db: Db | Tx,
	projects: readonly ProjectId[],
	name: string,
	version: string,
) =>
	db
		.select({ one: sql<number>`1` })
		.from(nodePackages)
		.where(
			and(
				inArray(nodePackages.projectId, [...projects]),
				isNull(nodePackages.sessionId),
				eq(nodePackages.name, name),
				eq(nodePackages.version, version),
			),
		)
		.limit(1);
