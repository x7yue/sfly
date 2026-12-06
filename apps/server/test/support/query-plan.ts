// 真库上看查询的执行计划：把生成的语句（参数写成字面值）交给 `EXPLAIN (ANALYZE, FORMAT JSON)`，再逐个节点检查。
import type pg from "pg";

export interface PlanNode {
	"Node Type": string;
	"Index Name"?: string;
	Filter?: string;
	"Actual Rows": number;
	"Rows Removed by Filter"?: number;
	Plans?: PlanNode[];
}

const literal = (value: unknown) =>
	typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

/** 语句里的 `$n` 换成参数的字面值。 */
export const inlineParams = (query: { sql: string; params: unknown[] }): string =>
	query.sql.replace(/\$(\d+)/g, (_, n: string) => literal(query.params[Number(n) - 1]));

export async function explainPlan(pool: pg.Pool, sqlText: string): Promise<PlanNode> {
	const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
		`explain (analyze, format json, costs off, timing off, summary off) ${sqlText}`,
	);
	return (rows[0] as { "QUERY PLAN": [{ Plan: PlanNode }] })["QUERY PLAN"][0].Plan;
}

const SCANS = new Set([
	"Seq Scan",
	"Bitmap Heap Scan",
	"Bitmap Index Scan",
	"Index Scan",
	"Index Only Scan",
]);

const walk = (
	node: PlanNode,
	visit: (node: PlanNode, parents: PlanNode[]) => void,
	parents: PlanNode[] = [],
) => {
	visit(node, parents);
	for (const child of node.Plans ?? []) walk(child, visit, [...parents, node]);
};

/**
 * 计划里不合格的地方，每条以检查编号开头：
 * E1 扫描只能是索引扫描；E2 只能用 `index`；E3 没有过滤（没有越过的行）；E4 每个扫描读的行数不超过 `rows`，并且有取前几行的节点盖在它上面；
 * E5 排序之下的扫描合计不超过 `2 * rows`。
 */
export function planFailures(plan: PlanNode, index: string, rows: number): string[] {
	const fails: string[] = [];
	walk(plan, (node, parents) => {
		if (!SCANS.has(node["Node Type"])) return;
		const scan = node["Node Type"];
		if (scan !== "Index Scan" && scan !== "Index Only Scan") {
			fails.push(`E1：${scan} 读了 ${node["Actual Rows"]} 行`);
		}
		if (node["Index Name"] !== undefined && node["Index Name"] !== index) {
			fails.push(`E2：用的是 ${node["Index Name"]}`);
		}
		if (node.Filter !== undefined || (node["Rows Removed by Filter"] ?? 0) > 0) {
			fails.push(
				`E3：有 Filter（越过 ${node["Rows Removed by Filter"] ?? 0} 行）：${node.Filter ?? ""}`,
			);
		}
		if (node["Actual Rows"] > rows || !parents.some((p) => p["Node Type"] === "Limit")) {
			fails.push(`E4：扫描读了 ${node["Actual Rows"]} 行，上面没有 Limit`);
		}
	});
	walk(plan, (node) => {
		if (node["Node Type"] !== "Sort" && node["Node Type"] !== "Incremental Sort") return;
		let read = 0;
		walk(node, (below) => {
			if (SCANS.has(below["Node Type"])) read += below["Actual Rows"];
		});
		if (read > 2 * rows) fails.push(`E5：排序之下的扫描共读了 ${read} 行`);
	});
	return fails;
}
