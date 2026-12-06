// 运行节点结果总量的列：加列语句、已存结果的初值、度量不小于应用侧、没有逐行子计划。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const FILE = join(defaultMigrationsDir, "0072_run_outputs_bytes.sql");
const BREAK = "--> statement-breakpoint";

const statements = async () => (await readFile(FILE, "utf8")).split(BREAK).map((s) => s.trim());

/** 相关子查询写法的回填语句（作为 EXPLAIN 检查的对照夹具）。 */
const CORRELATED = `INSERT INTO run_quotas (run_id, outputs_bytes)
SELECT r.id,
       coalesce((SELECT sum(octet_length(t.outputs::text))
                 FROM chain_instances c JOIN tasks t ON t.chain_instance_id = c.id
                 WHERE c.run_id = r.id AND t.outputs IS NOT NULL), 0)
     + coalesce((SELECT sum(octet_length(v.sealed)) FROM run_vaults v WHERE v.run_id = r.id), 0)
FROM runs r WHERE r.status = 'running'
ON CONFLICT (run_id) DO UPDATE SET outputs_bytes = excluded.outputs_bytes`;

/** 聚合子查询里不按运行状态限定的写法（只在最外层丢弃已结束的运行），作为读取范围检查的对照夹具。 */
const UNRESTRICTED = `INSERT INTO run_quotas (run_id, outputs_bytes)
SELECT r.id, coalesce(tb.n, 0) + coalesce(vb.n, 0)
FROM runs r
LEFT JOIN (SELECT c.run_id, sum(coalesce(octet_length(t.outputs::text), 0)
                               + coalesce(octet_length(t.error_message), 0)
                               + coalesce(octet_length(t.error_location), 0)) AS n
           FROM chain_instances c JOIN tasks t ON t.chain_instance_id = c.id
           WHERE t.outputs IS NOT NULL OR t.error_message IS NOT NULL OR t.error_location IS NOT NULL
           GROUP BY c.run_id) tb ON tb.run_id = r.id
LEFT JOIN (SELECT v.run_id, sum(octet_length(v.sealed)) AS n FROM run_vaults v GROUP BY v.run_id) vb
  ON vb.run_id = r.id
WHERE r.status = 'running'
ON CONFLICT (run_id) DO UPDATE SET outputs_bytes = excluded.outputs_bytes`;

/** 计划树里读指定表的节点的类型。 */
function scansOf(node: unknown, table: string): string[] {
	if (Array.isArray(node)) return node.flatMap((n) => scansOf(n, table));
	if (typeof node !== "object" || node === null) return [];
	const record = node as Record<string, unknown>;
	const own = record["Relation Name"] === table ? [String(record["Node Type"])] : [];
	return [...own, ...Object.values(record).flatMap((v) => scansOf(v, table))];
}

/** 计划树里有没有子计划节点（逐行执行的子查询）。 */
function hasSubPlan(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(hasSubPlan);
	if (typeof node !== "object" || node === null) return false;
	const record = node as Record<string, unknown>;
	if (record["Parent Relationship"] === "SubPlan") return true;
	if (typeof record["Subplan Name"] === "string" && record["Subplan Name"].startsWith("SubPlan")) {
		return true;
	}
	return Object.values(record).some(hasSubPlan);
}

const SEALED = 41;

describe("运行节点结果总量的列", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let live: string;
	let sealed: string;
	let ended: string;
	let counted: number;

	const sql = (text: string, values: unknown[] = []) => queryRows(cp.database.url, text, values);
	const used = async (runId: string) =>
		(
			await sql(
				"select inputs_bytes::text as i, outputs_bytes::text as o from run_quotas where run_id = $1",
				[runId],
			)
		).map((r) => [Number(r.i), Number(r.o)]);
	/** 一个运行里已存结果的口径：任务的结果和失败文字，加上加密副本。 */
	const storedBytes = async (runId: string): Promise<number> => {
		const [row] = await sql(
			`select coalesce((select sum(coalesce(octet_length(t.outputs::text), 0) + coalesce(octet_length(t.error_message), 0) + coalesce(octet_length(t.error_location), 0)) from tasks t where t.run_id = $1), 0)
			      + coalesce((select sum(octet_length(v.sealed)) from run_vaults v where v.run_id = $1), 0) as n`,
			[runId],
		);
		return Number(row?.n);
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const plain = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("p")] },
						echo("a", { v: "${{ params.p }}" }),
						echo("b", { v: "${{ params.p }}" }),
					],
				],
				[],
			),
		);
		live = await api.triggerOk(plain, { p: "live" });
		sealed = await api.triggerOk(plain, { p: "sealed" });
		ended = await api.triggerOk(plain, { p: "ended" });
		const first = [];
		for (let i = 0; i < 3; i++) first.push(await agent.nextAssign());
		for (const task of first) await agent.succeed(task, { v: "x".repeat(100) });
		// 第二个节点：结束第三个运行，另外两个留在运行中。
		const second = [];
		for (let i = 0; i < 3; i++) second.push(await agent.nextAssign());
		await agent.succeed(second.find((t) => t.runId === ended) as (typeof second)[number], {
			v: "ok",
		});
		expect((await api.run(ended)).status).toBe("success");
		await sql(
			"insert into run_vaults (run_id, sealed) values ($1, decode(repeat('ab', $2::int), 'hex')) on conflict (run_id) do update set sealed = excluded.sealed",
			[sealed, SEALED],
		);
		// 一个任务有失败文字：30 个两字节字符和 3 字节的位置，是 63 个字节。
		await sql(
			"update tasks set status = 'failed', error_kind = 'node_error', error_message = repeat('é', 30), error_location = 'loc' where id = (select id from tasks where run_id = $1 and outputs is null order by id limit 1)",
			[live],
		);
		counted = (await used(live))[0]?.[1] as number;
	}, 60_000);
	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("语句文件：先加列、再回填，没有注释", async () => {
		const [alter, fill, ...rest] = await statements();
		expect(rest).toEqual([]);
		expect(alter).toBe(
			'ALTER TABLE "run_quotas" ADD COLUMN "outputs_bytes" bigint DEFAULT 0 NOT NULL;',
		);
		expect(fill).toMatch(/^INSERT INTO "run_quotas"/);
		expect(fill).toContain('ON CONFLICT ("run_id") DO UPDATE');
		const body = (await readFile(FILE, "utf8")).split(BREAK).join("");
		expect(body).not.toMatch(/--|\/\*/);
	});

	it("新列没有值时是 0，不能为空", async () => {
		const [column] = await sql(
			"select column_default, is_nullable from information_schema.columns where table_name = 'run_quotas' and column_name = 'outputs_bytes'",
		);
		expect(column).toEqual({ column_default: "0", is_nullable: "NO" });
	});

	it("回填：运行中的运行得到已存结果的字节数，已结束的运行没有", async () => {
		const [, fill] = await statements();
		await sql("delete from run_quotas");
		await sql(fill as string);
		expect((await used(live))[0]?.[1]).toBe(await storedBytes(live));
		expect((await used(sealed))[0]?.[1]).toBe(await storedBytes(sealed));
		expect(await storedBytes(sealed)).toBeGreaterThanOrEqual(SEALED);
		expect(await used(ended)).toEqual([]);
		// 库里的度量不小于运行时记下的数。
		expect((await used(live))[0]?.[1]).toBeGreaterThanOrEqual(counted);
	});

	it("回填：失败文字按存下的字节数计（精确值，多字节字符按字节），加在结果和加密副本之上", async () => {
		const [, fill] = await statements();
		await sql("delete from run_quotas");
		await sql(fill as string);
		const [row] = await sql(
			"select coalesce(sum(octet_length(outputs::text)), 0) + coalesce((select sum(octet_length(sealed)) from run_vaults where run_id = $1), 0) as n from tasks where run_id = $1",
			[live],
		);
		expect((await used(live))[0]?.[1]).toBe(Number(row?.n) + 63);
	});

	it("已有一行时只改结果那一列，输入那一列不动；再执行一遍结果不变", async () => {
		const [, fill] = await statements();
		await sql("update run_quotas set inputs_bytes = 7, outputs_bytes = 1 where run_id = $1", [
			live,
		]);
		await sql(fill as string);
		const once = await used(live);
		expect(once).toEqual([[7, await storedBytes(live)]]);
		await sql(fill as string);
		expect(await used(live)).toEqual(once);
	});

	describe("计划里没有逐行执行的子查询", () => {
		const plan = async (text: string) => {
			const [row] = await sql(`EXPLAIN (FORMAT JSON) ${text}`);
			return row?.["QUERY PLAN"];
		};

		it("检查函数：相关子查询写法有，分组聚合写法没有", async () => {
			expect(hasSubPlan(await plan(CORRELATED))).toBe(true);
			const [, fill] = await statements();
			expect(hasSubPlan(await plan(fill as string))).toBe(false);
		});

		it("已结束的运行很多时只读运行中的运行的任务；不限定运行状态的写法读全部任务（对照）", async () => {
			// 把已结束的运行复制成很多份：运行、链实例、任务各复制一遍，id 换新的。
			await sql(`
					with rmap as (select gen_random_uuid() as new_id from generate_series(1, 600)),
					r as (
						insert into runs
						select (jsonb_populate_record(null::runs, to_jsonb(r) || jsonb_build_object('id', m.new_id, 'status', 'success'))).*
						from runs r, rmap m where r.id = '${ended}'
						returning id
					),
					cmap as (
						select c.id as old_id, gen_random_uuid() as new_id, r.id as new_run
						from chain_instances c, r where c.run_id = '${ended}'
					),
					c as (
						insert into chain_instances
						select (jsonb_populate_record(null::chain_instances, to_jsonb(c) || jsonb_build_object('id', cm.new_id, 'run_id', cm.new_run))).*
						from chain_instances c join cmap cm on cm.old_id = c.id
						returning id
					)
					insert into tasks
					select (jsonb_populate_record(null::tasks, to_jsonb(t) || jsonb_build_object('id', gen_random_uuid(), 'run_id', cm.new_run, 'chain_instance_id', cm.new_id))).*
					from tasks t join cmap cm on cm.old_id = t.chain_instance_id
					where exists (select 1 from c)`);
			await sql("analyze runs");
			await sql("analyze chain_instances");
			await sql("analyze tasks");
			const [{ n } = { n: "0" }] = await sql(
				"select count(*)::text as n from tasks t join runs r on r.id = t.run_id where r.status = 'success'",
			);
			expect(Number(n)).toBeGreaterThan(1000);
			const [, fill] = await statements();
			expect(scansOf(await plan(fill as string), "tasks")).not.toContain("Seq Scan");
			expect(scansOf(await plan(fill as string), "tasks").length).toBeGreaterThan(0);
			expect(scansOf(await plan(UNRESTRICTED), "tasks")).toContain("Seq Scan");
		});
	});
});
