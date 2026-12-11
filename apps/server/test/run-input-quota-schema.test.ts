// 运行节点输入总量的表：建表语句、已存输入的初值、度量不小于应用侧、没有逐行子计划。
// HTTP API + 讲真实 gRPC 的假 Agent + 真实 PostgreSQL。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonBytes } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { queryRows } from "./support/assign-size-fixture.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const FILE = join(defaultMigrationsDir, "0054_run_quotas.sql");
const BREAK = "--> statement-breakpoint";

const statements = async () => (await readFile(FILE, "utf8")).split(BREAK).map((s) => s.trim());

/** 相关子查询写法的语句（作为 EXPLAIN 检查的对照夹具）。 */
const CORRELATED = `INSERT INTO run_quotas (run_id, inputs_bytes)
SELECT r.id,
       coalesce((SELECT sum(octet_length(t.inputs::text))
                 FROM chain_instances c JOIN tasks t ON t.chain_instance_id = c.id
                 WHERE c.run_id = r.id AND t.inputs IS NOT NULL), 0)
     + coalesce((SELECT sum(octet_length(c.params::text))
                 FROM chain_instances c
                 WHERE c.run_id = r.id AND c.depth > 0), 0)
FROM runs r WHERE r.status = 'running'
ON CONFLICT (run_id) DO NOTHING`;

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

describe("运行节点输入总量的表", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	let live: string;
	let withSubflow: string;
	let ended: string;

	const sql = (text: string, values: unknown[] = []) => queryRows(cp.database.url, text, values);
	const quotaOf = async (runId: string) =>
		(await sql("select inputs_bytes::text as n from run_quotas where run_id = $1", [runId])).map(
			(r) => Number(r.n),
		);
	/** 一个运行里已存的节点输入的口径：任务输入加子流程参数。 */
	const storedBytes = async (runId: string): Promise<number> => {
		const [row] = await sql(
			`select coalesce((select sum(octet_length(t.inputs::text)) from tasks t where t.run_id = $1 and t.inputs is not null), 0)
			      + coalesce((select sum(octet_length(c.params::text)) from chain_instances c where c.run_id = $1 and c.depth > 0), 0) as n`,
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
					],
				],
				[],
			),
		);
		const nested = await api.orchestrationWith(
			orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("p")] },
						spawn("go", { x: "${{ params.p }}" }),
						echo("b", { v: "${{ params.p }}" }),
					],
					[
						{ id: "sub", kind: "subflow_entry", name: "sub", params: [param("x")] },
						echo("s", { v: "${{ params.x }}" }),
					],
				],
				[["go", "sub"]],
			),
		);
		live = await api.triggerOk(plain, { p: "live" });
		withSubflow = await api.triggerOk(nested, { p: "nested-value" });
		ended = await api.triggerOk(plain, { p: "ended" });
		// 四个任务：普通运行两个、带子流程的运行两个（主链一个、子流程一个）；结束第三个运行。
		const tasks = [];
		for (let i = 0; i < 4; i++) tasks.push(await agent.nextAssign());
		await agent.succeed(tasks.find((t) => t.runId === ended) as (typeof tasks)[number]);
		expect((await api.run(ended)).status).toBe("success");
	}, 60_000);
	afterAll(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	it("建表语句文件里没有注释", async () => {
		const [create, fill, ...rest] = await statements();
		expect(rest).toEqual([]);
		expect(create).toMatch(/^CREATE TABLE "run_quotas"/);
		expect(fill).toMatch(/^INSERT INTO "run_quotas"/);
		expect(fill).toContain('ON CONFLICT ("run_id") DO NOTHING');
		const body = (await readFile(FILE, "utf8")).split(BREAK).join("");
		expect(body).not.toMatch(/--|\/\*/);
	});

	it("运行节点输入总量与已存输入一致", async () => {
		const [, fill] = await statements();
		await sql("delete from run_quotas");
		await sql(fill as string);
		expect(await quotaOf(live)).toEqual([await storedBytes(live)]);
		expect(await quotaOf(withSubflow)).toEqual([await storedBytes(withSubflow)]);
		expect(await storedBytes(withSubflow)).toBeGreaterThan(0);
		expect(await quotaOf(ended)).toEqual([]);
	});

	it("建表语句可重复执行", async () => {
		const [, fill] = await statements();
		await sql("delete from run_quotas");
		await sql(fill as string);
		const before = await sql(
			"select run_id, inputs_bytes::text as n from run_quotas order by run_id",
		);
		const again = await sql(fill as string);
		expect(again).toEqual([]);
		await sql("update run_quotas set inputs_bytes = 7 where run_id = $1", [live]);
		await sql(fill as string);
		expect(await quotaOf(live)).toEqual([7]);
		const after = await sql(
			"select run_id, inputs_bytes::text as n from run_quotas order by run_id",
		);
		expect(after.map((r) => r.run_id)).toEqual(before.map((r) => r.run_id));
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
	});
});

/** 键按字典序排列的 JSON 文本（jsonb 输出的键序和原文不同，比较值时不看键序）。 */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** 带种子的伪随机数。 */
function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const NUMBERS = [
	"0",
	"-0",
	"1",
	"-1",
	"0.1",
	"1e21",
	"1e-7",
	"1.5e300",
	"12345678901234567890",
	"3.14159",
];
const STRINGS = ["", "a", "é", "😀", "\\u0001", '\\n\\t\\"\\\\', "x".repeat(40), "混合😀é\\u001f"];

describe("库里的度量不小于应用侧", () => {
	let cp: TestControlPlane;
	const draw = rng(20261206);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(draw() * items.length)] as T;

	/** 一个随机 JSON 文本；`shuffle` 时对象的键序随机，`dup` 时有的键写两三次。 */
	const text = (depth: number, shuffle: boolean, dup: boolean): string => {
		const kind = depth <= 0 ? Math.floor(draw() * 4) : Math.floor(draw() * 6);
		if (kind === 0) return pick(NUMBERS);
		if (kind === 1) return `"${pick(STRINGS)}"`;
		if (kind === 2) return pick(["true", "false", "null"]);
		if (kind === 3) return pick(["[]", "{}", `"k"`]);
		if (kind === 4) {
			const n = Math.floor(draw() * 4);
			return `[${Array.from({ length: n }, () => text(depth - 1, shuffle, dup)).join(",")}]`;
		}
		const keys = Array.from({ length: 1 + Math.floor(draw() * 4) }, (_, i) => `k${i}`);
		const entries = keys.flatMap((k) =>
			dup && draw() < 0.4
				? Array.from(
						{ length: 2 + Math.floor(draw() * 2) },
						() => `"${k}":${text(depth - 1, shuffle, dup)}`,
					)
				: [`"${k}":${text(depth - 1, shuffle, dup)}`],
		);
		if (shuffle) entries.sort(() => draw() - 0.5);
		return `{${entries.join(",")}}`;
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
	});
	afterAll(async () => {
		await cp?.close();
	});

	const measured = async (raw: string[]) => {
		const rows = await queryRows<{ n: string; out: string }>(
			cp.database.url,
			"select octet_length(x::jsonb::text)::text as n, x::jsonb::text as out from unnest($1::text[]) with ordinality as t(x, i) order by i",
			[raw],
		);
		return rows.map((r) => ({ db: Number(r.n), out: r.out }));
	};
	const app = (raw: string) => jsonBytes(JSON.parse(raw), 1e12).bytes;

	it("普通值、同一组键的不同排列、重复键的原文：库里的度量都不小于应用侧，两边比较的是同一个值", async () => {
		const plain = Array.from({ length: 3000 }, () => text(3, false, false));
		const permuted = Array.from({ length: 1000 }, () => {
			// 同一个值的三种键序：用同一个种子的随机序列生成三遍键序。
			const seed = Math.floor(draw() * 1e9);
			const make = (shuffleSeed: number) => {
				const local = rng(seed);
				const shuffled = rng(shuffleSeed);
				const entries = Array.from({ length: 2 + Math.floor(local() * 4) }, (_, i) => [
					`k${i}`,
					local() < 0.5
						? (NUMBERS[Math.floor(local() * NUMBERS.length)] as string)
						: `{"a":${NUMBERS[Math.floor(local() * NUMBERS.length)]},"b":"${STRINGS[Math.floor(local() * STRINGS.length)]}"}`,
				]);
				const order = entries
					.map((e) => [shuffled(), e] as const)
					.sort((x, y) => (x[0] as number) - (y[0] as number));
				return `{${order.map(([, [k, v]]) => `"${k}":${v}`).join(",")}}`;
			};
			return [make(1), make(2), make(3)];
		});
		const duplicated = Array.from({ length: 2000 }, () => text(3, true, true));
		const handwritten = [
			`{"k":{"a":[1,2,3,{"z":1}],"b":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"},"k":1}`,
			`{"k":1,"k":{"a":[1,2,3,{"z":1}],"b":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}}`,
			`{"o":{"k":1,"k":"s","k":[1,2]}}`,
			`[{"k":1,"k":2},{"k":{"k":1,"k":2},"k":3}]`,
		];

		const all = [...plain, ...permuted.flat(), ...duplicated, ...handwritten];
		const results = await measured(all);
		let maxRatio = 0;
		for (const [i, raw] of all.entries()) {
			const result = results[i] as { db: number; out: string };
			expect(canonical(JSON.parse(result.out)), raw).toBe(canonical(JSON.parse(raw)));
			const bytes = app(raw);
			expect(result.db, raw).toBeGreaterThanOrEqual(bytes);
			maxRatio = Math.max(maxRatio, result.db / Math.max(bytes, 1));
		}
		expect(maxRatio).toBeGreaterThan(1);
		// 同一组键的三种排列：库里的度量相同。
		const offset = plain.length;
		for (let i = 0; i < permuted.length; i++) {
			const [a, b, c] = [0, 1, 2].map((j) => (results[offset + 3 * i + j] as { db: number }).db);
			expect(b, `${permuted[i]}`).toBe(a);
			expect(c, `${permuted[i]}`).toBe(a);
		}
	}, 120_000);
});
