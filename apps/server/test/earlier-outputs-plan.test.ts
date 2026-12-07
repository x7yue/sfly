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
	Plans?: PlanNode[];
}

function nodesOf(plan: PlanNode): PlanNode[] {
	return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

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
		const built = await database.db.transaction(async (tx) =>
			earlierOutputsQuery(tx, chain, refs, new Set(), 1 << 22).toSQL(),
		);
		const { rows } = await client.query(
			`explain (analyze, format json, costs off, timing off) ${built.sql}`,
			built.params as unknown[],
		);
		const plan = (rows[0]?.["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0]?.Plan as PlanNode;
		const all = nodesOf(plan);
		const sum = (list: PlanNode[], pick: (node: PlanNode) => number) =>
			list.reduce((acc, node) => acc + pick(node), 0);
		const rowsOf = (node: PlanNode) => node["Actual Rows"] * node["Actual Loops"];
		const expand = all.filter((node) => node["Function Name"] === "jsonb_each_text");
		const others = all.filter(
			(node) => SCANS.includes(node["Node Type"]) && node["Function Name"] !== "jsonb_each_text",
		);
		const reads = all.filter((node) => node["Relation Name"] === "tasks");
		return {
			expected: count * KEYS,
			expanded: sum(expand, rowsOf),
			others: sum(others, rowsOf),
			readLoops: sum(reads, (node) => node["Actual Loops"]),
			reads: reads.length,
		};
	}

	it("读取语句的执行计划符合预期", async () => {
		for (const count of [20, 200]) {
			const seen = await work(count);
			expect(seen.expanded).toBeGreaterThan(0);
			expect(seen.expanded).toBeLessThanOrEqual(2 * seen.expected + 100);
			expect(seen.others).toBeLessThanOrEqual(16 * seen.expected + 1000);
			expect(seen.reads).toBeGreaterThan(0);
			expect(seen.readLoops).toBeLessThanOrEqual(1);
		}
	}, 120_000);
});
