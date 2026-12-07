// 前面节点的输出：读取语句的执行计划。
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { tasks } from "../src/db/schema.js";
import { earlierOutputsQuery } from "../src/engine/earlier-outputs.js";
import { ApiClient } from "./support/api-client.js";
import { orchestration } from "./support/chains.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Function Name"?: string;
	"Actual Rows": number;
	"Actual Loops": number;
	"CTE Name"?: string;
	"Rows Removed by Filter"?: number;
	"Rows Removed by Join Filter"?: number;
	"Rows Removed by Index Recheck"?: number;
	Plans?: PlanNode[];
}

function nodesOf(plan: PlanNode): PlanNode[] {
	return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

const SEED_BIG = `insert into tasks (id, run_id, chain_instance_id, node_id, attempt, project_id, status, queued_at, outputs)
	select gen_random_uuid(), $1, $2, 'n0', g, 'default', 'success', now(), o.v
	from generate_series(1, $3::int) g,
		(select jsonb_object_agg('k' || k, repeat(k::text, 4)) as v from generate_series(0, 3999) k) o`;

const READ_ONCE =
	"select count(jsonb_typeof(outputs)) from tasks where chain_instance_id = $1 and status = 'success'";

const removedOf = (node: PlanNode): number =>
	(node["Rows Removed by Filter"] ?? 0) +
	(node["Rows Removed by Join Filter"] ?? 0) +
	(node["Rows Removed by Index Recheck"] ?? 0);

const KEYS = 10;
const SCANS = ["Function Scan", "CTE Scan", "Seq Scan", "Values Scan", "Result"];

describe("前面节点的输出：读取语句的执行计划", () => {
	let cp: TestControlPlane;
	let database: Database;
	let client: pg.Client;
	let runId: string;
	let chain: string;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		const id = await api.orchestrationWith(
			orchestration([[{ id: "entry", kind: "entry", params: [] }]], []),
		);
		runId = await api.triggerOk(id);
		chain = (await api.run(runId)).chains[0]?.id as string;
		database = openDatabase(cp.database.url, () => {});
		client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
	}, 90_000);
	afterAll(async () => {
		await client?.end();
		await database?.close();
		await cp?.close();
	});

	/** 任意查询的执行计划。 */
	async function explain(text: string, params: unknown[]): Promise<PlanNode> {
		const { rows } = await client.query(
			`explain (analyze, buffers, format json, costs off, timing off) ${text}`,
			params,
		);
		return (rows[0]?.["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0]?.Plan as PlanNode;
	}

	/** 运行 run，并数它读了 tasks 自己的存储（堆、索引、大字段表及其索引）多少块；系统目录等别的表不计。 */
	async function withTasksReads<T>(run: () => Promise<T>): Promise<{ result: T; reads: number }> {
		const count = async (): Promise<number> => {
			const { rows } = await client.query(
				`with t as (select oid, reltoastrelid from pg_class where oid = 'tasks'::regclass)
				 select 'heap' as part, coalesce(pg_stat_get_xact_blocks_fetched(t.oid), 0)::int as n from t
				 union all
				 select 'index', coalesce(sum(pg_stat_get_xact_blocks_fetched(i.indexrelid)), 0)::int
					from pg_index i, t where i.indrelid = t.oid
				 union all
				 select 'toast', coalesce(pg_stat_get_xact_blocks_fetched(t.reltoastrelid), 0)::int from t
				 union all
				 select 'toast_index', coalesce(sum(pg_stat_get_xact_blocks_fetched(i.indexrelid)), 0)::int
					from pg_index i, t where i.indrelid = t.reltoastrelid`,
			);
			return rows.reduce((sum, row) => sum + (row.n as number), 0);
		};
		await client.query("begin");
		try {
			const before = await count();
			const result = await run();
			return { result, reads: (await count()) - before };
		} finally {
			await client.query("rollback");
		}
	}

	/** 读取语句的执行计划。 */
	async function planOf(refs: Map<string, Map<string, number>>): Promise<PlanNode> {
		const built = await database.db.transaction(async (tx) =>
			earlierOutputsQuery(tx, chain, refs, new Set(), 1 << 22).toSQL(),
		);
		return explain(built.sql, built.params as unknown[]);
	}

	/** 某个任务数下，语句的执行计划。 */
	async function work(count: number) {
		await client.query("delete from tasks where chain_instance_id = $1", [chain]);
		const keys = Array.from({ length: KEYS }, (_, k) => `k${k}`);
		const output = Object.fromEntries(keys.map((key) => [key, "v"]));
		await database.db.insert(tasks).values(
			Array.from({ length: count }, (_, n) => ({
				id: randomUUID(),
				runId,
				chainInstanceId: chain,
				nodeId: `n${n}`,
				attempt: 1,
				projectId: "default" as never,
				status: "success" as const,
				queuedAt: new Date(),
				outputs: output,
			})),
		);
		const refs = new Map(
			Array.from({ length: count }, (_, n) => [
				`n${n}`,
				new Map(keys.map((key) => [key, 1] as const)),
			]),
		);
		const plan = await planOf(refs);
		const all = nodesOf(plan);
		const sum = (list: PlanNode[], pick: (node: PlanNode) => number) =>
			list.reduce((acc, node) => acc + pick(node), 0);
		const rowsOf = (node: PlanNode) => node["Actual Rows"] * node["Actual Loops"];
		const expand = all.filter((node) => node["Function Name"] === "jsonb_each_text");
		const others = all.filter(
			(node) => SCANS.includes(node["Node Type"]) && node["Function Name"] !== "jsonb_each_text",
		);
		const reads = all.filter((node) => node["Relation Name"] === "tasks");
		const dropped = sum(
			all.filter((node) => node["Relation Name"] !== "tasks"),
			(node) => removedOf(node) * node["Actual Loops"],
		);
		const repeated = all.filter(
			(node) =>
				node["CTE Name"] !== undefined &&
				node["Actual Rows"] + removedOf(node) > 1 &&
				node["Actual Loops"] > 1,
		).length;
		return {
			expected: count * KEYS,
			expanded: sum(expand, rowsOf),
			others: sum(others, rowsOf),
			readLoops: sum(reads, (node) => node["Actual Loops"]),
			dropped,
			repeated,
			reads: reads.length,
		};
	}

	it("读取语句的执行计划符合预期", async () => {
		for (const count of [20, 200]) {
			const seen = await work(count);
			expect(seen.expanded).toBeGreaterThan(0);
			expect(seen.expanded).toBeLessThanOrEqual(2 * seen.expected + 100);
			expect(seen.others).toBeLessThanOrEqual(16 * seen.expected + 1000);
			expect(seen.dropped).toBeLessThanOrEqual(2 * seen.expected + 100);
			expect(seen.repeated).toBe(0);
			expect(seen.reads).toBeGreaterThan(0);
			expect(seen.readLoops).toBeLessThanOrEqual(1);
		}
	}, 120_000);

	it("读取语句的执行计划符合预期（二）", async () => {
		const refsOf = (count: number) =>
			new Map([["n0", new Map(Array.from({ length: count }, (_, k) => [`k${k}`, 1] as const))]]);
		for (const tasksCount of [1, 30]) {
			await client.query("delete from tasks where chain_instance_id = $1", [chain]);
			await client.query(SEED_BIG, [runId, chain, tasksCount]);
			const { reads: once } = await withTasksReads(() => explain(READ_ONCE, [chain]));
			for (const referenced of [200, 2000]) {
				const { result: plan, reads: amount } = await withTasksReads(() =>
					planOf(refsOf(referenced)),
				);
				const expanded = nodesOf(plan)
					.filter((node) => node["Function Name"] === "jsonb_each_text")
					.reduce((acc, node) => acc + node["Actual Rows"] * node["Actual Loops"], 0);
				expect(expanded).toBeLessThanOrEqual(2 * tasksCount * referenced + 100);
				expect(amount, `${tasksCount}/${referenced}`).toBeLessThanOrEqual(2 * once + 50);
			}
		}
	}, 120_000);
});
