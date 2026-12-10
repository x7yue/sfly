// 任务按运行读取的语句：执行计划。
// - 运行里等待中的停止子流程节点任务的查询（引擎在子流程结束后发的那一条）；
// - 运行视图读一个运行的任务的查询（看板、状态、完整三种）。
// 语句取自引擎和 `readRuns` 实际发给数据库的那一条（文字和参数原样），在种进别的运行的库里用 `explain` 看计划：
// 前者走 `tasks_run_inputs`，后者走 `tasks_run`。
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/database.js";
import { readRuns } from "../src/runs/run-read.js";
import { ApiClient } from "./support/api-client.js";
import { chainOf, echo, orchestration, spawn, statuses } from "./support/chains.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Index Cond"?: string;
	Plans?: PlanNode[];
}

const nodesOf = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];

interface Statement {
	text: string;
	values: unknown[];
}

/** 开始记录发给数据库的语句（文字和参数）；`stop` 之后不再记。 */
function recordStatements() {
	const seen: Statement[] = [];
	const original = pg.Client.prototype.query as unknown as (...args: unknown[]) => unknown;
	const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
		this: pg.Client,
		...args: unknown[]
	) {
		const [first, second] = args;
		// drizzle 调 `query(配置, 参数)`：参数在第二个位置，也可能在配置里。
		const config =
			typeof first === "string"
				? { text: first }
				: (first as { text?: string; values?: unknown[] });
		const values = Array.isArray(second) ? second : (config.values ?? []);
		seen.push({ text: config.text ?? "", values });
		return original.apply(this, args);
	} as never);
	return { seen, stop: () => spy.mockRestore() };
}

/** 语句里读 tasks 的 from 子句。 */
const readsTasks = (s: Statement) => /from "tasks"/.test(s.text);
const waitingStops = (s: Statement) => readsTasks(s) && s.text.includes(`->> 'subflow'`);
const byRun = (s: Statement) => readsTasks(s) && /"run_id" in \(/.test(s.text);

const stop = { id: "stop", kind: "stop_subflow", subflow: "mon" };

/** 库里先种进的别的运行：运行数、每个运行的链实例数和每个链实例的任务数（都是已经成功的任务）。 */
const OTHER_RUNS = 300;
const CHAINS_PER_RUN = 40;
const TASKS_PER_CHAIN = 5;

describe("任务按运行读取的执行计划", () => {
	let cp: TestControlPlane;
	let database: Database;
	let client: pg.Client;
	let runId: string;
	let stopQueries: Statement[];

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const recording = recordStatements();
		try {
			// 停止子流程节点在等：子流程里的任务被取消结束后，引擎找等待它的停止子流程节点任务。
			const id = await api.orchestrationWith(
				orchestration(
					[
						[
							{ id: "entry", kind: "entry", params: [] },
							spawn("spawn"),
							echo("load"),
							stop,
							echo("cleanup"),
						],
						[{ id: "mon", kind: "subflow_entry", name: "mon", params: [] }, echo("watch")],
					],
					[["spawn", "mon"]],
				),
			);
			runId = await api.triggerOk(id);
			const first = new Map<string, AssignedTask>();
			for (let i = 0; i < 2; i++) {
				const task = await agent.nextAssign();
				first.set(task.nodeId, task);
			}
			await agent.succeed(first.get("load") as AssignedTask);
			await agent.nextCancel();
			await agent.cancelled(first.get("watch") as AssignedTask);
			const cleanup = await agent.nextAssign();
			expect(cleanup.nodeId).toBe("cleanup");
			await agent.succeed(cleanup);
			const run = await api.run(runId);
			expect(statuses(chainOf(run, "entry"))).toMatchObject({ stop: "success" });
			stopQueries = recording.seen.filter(waitingStops);
		} finally {
			recording.stop();
			await agent.disconnect();
		}

		database = openDatabase(cp.database.url, () => {});
		client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		await seedOtherRuns();
	}, 120_000);

	afterAll(async () => {
		await client?.end();
		await database?.close();
		await cp?.close();
	});

	/** 种进别的运行：运行、链实例、任务一起，最后更新统计信息。 */
	async function seedOtherRuns(): Promise<void> {
		await client.query(
			`create temp table other_runs as
			select gen_random_uuid() as id, r.project_id, r.orchestration_id, r.orchestration_version_id
			from runs r, generate_series(1, $2::int) g where r.id = $1`,
			[runId, OTHER_RUNS],
		);
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at)
			select id, orchestration_id, orchestration_version_id, project_id, '测试', '{}', 'success', now(), now() from other_runs`,
		);
		await client.query(
			`create temp table other_chains as
			select gen_random_uuid() as id, o.id as run_id, o.project_id, c
			from other_runs o, generate_series(1, $1::int) c`,
			[CHAINS_PER_RUN],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			select id, run_id, 'chain' || c, case when c = 1 then 0 else 1 end, '{}', 'success', now(), now() from other_chains`,
		);
		await client.query(
			`insert into tasks (id, run_id, chain_instance_id, node_id, attempt, project_id, status, queued_at, started_at, ended_at)
			select gen_random_uuid(), c.run_id, c.id, 'n' || k, 1, c.project_id, 'success', now(), now(), now()
			from other_chains c, generate_series(1, $1::int) k`,
			[TASKS_PER_CHAIN],
		);
		await client.query("analyze runs");
		await client.query("analyze chain_instances");
		await client.query("analyze tasks");
	}

	/** 语句在这个库里的执行计划（只看计划，不执行）。 */
	async function planOf(statement: Statement): Promise<PlanNode> {
		const { rows } = await client.query(
			`explain (format json, costs off) ${statement.text}`,
			statement.values,
		);
		return (rows[0]?.["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0]?.Plan as PlanNode;
	}

	/** 计划里 tasks 上的 Seq Scan 节点，和用到的索引。 */
	const summarize = (plan: PlanNode) => {
		const nodes = nodesOf(plan);
		return {
			seqScans: nodes.filter((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "tasks")
				.length,
			indexes: nodes.flatMap((n) => (n["Index Name"] ? [n["Index Name"]] : [])),
			/** 每个索引节点用到的索引条件（索引名 → 条件）。 */
			conditions: nodes.flatMap((n) =>
				n["Index Name"] ? [{ index: n["Index Name"], cond: n["Index Cond"] ?? "" }] : [],
			),
		};
	};

	it("引擎找等待中的停止子流程节点任务的语句：走 tasks_run_inputs", async () => {
		expect(stopQueries.length, "引擎发出的这条语句").toBeGreaterThanOrEqual(1);
		for (const statement of stopQueries) {
			expect(statement.values, "语句的参数里有这个运行").toContain(runId);
			const { seqScans, indexes, conditions } = summarize(await planOf(statement));
			expect(seqScans, JSON.stringify(indexes)).toBe(0);
			expect(indexes).toContain("tasks_run_inputs");
			// 索引条件里除了运行，子流程那一列也用上了。
			const used = conditions.filter((c) => c.index === "tasks_run_inputs");
			expect(
				used.some((c) => c.cond.includes("subflow")),
				JSON.stringify(used),
			).toBe(true);
		}
	});

	it.each([
		"board",
		"state",
		"full",
	] as const)("运行视图读一个运行的任务（%s）：走 tasks_run", async (detail) => {
		const recording = recordStatements();
		try {
			const reads =
				detail === "board"
					? await readRuns(database.db, [runId], "board")
					: detail === "state"
						? await readRuns(database.db, [runId], "state")
						: await readRuns(database.db, [runId], "full");
			expect(reads.get(runId)?.chains.length).toBeGreaterThan(0);
		} finally {
			recording.stop();
		}
		const statements = recording.seen.filter(byRun);
		expect(statements.length, "读任务的那条语句").toBeGreaterThanOrEqual(1);
		for (const statement of statements) {
			expect(statement.values, "语句的参数里有这个运行").toContain(runId);
			const { seqScans, indexes } = summarize(await planOf(statement));
			expect(seqScans, JSON.stringify(indexes)).toBe(0);
			expect(indexes).toContain("tasks_run");
		}
	});
});
