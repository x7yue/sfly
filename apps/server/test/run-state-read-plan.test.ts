// 节点输入里的运行状态 `${{ run.state }}`：派发时读这个运行的任务的语句。
// 语句取自引擎派发时实际发给数据库的那一条（文字和参数原样），在种进别的运行的库里用 `explain` 看计划：
// 走 `tasks_run`。别的运行用真实的形状：运行、链实例、任务一起种。
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { echo } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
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

/** 读任务的语句：按运行读、按尝试次数排序。 */
const readsTasksOfRuns = (s: Statement) =>
	/from "tasks"/.test(s.text) &&
	/"run_id" in \(/.test(s.text) &&
	/order by "tasks"\."attempt"/.test(s.text);

/** 别的运行：运行数、每个运行的链实例数、每个链实例的任务数。 */
const OTHER_RUNS = 4000;
const CHAINS_PER_RUN = 5;
const TASKS_PER_CHAIN = 2;

/** 引用运行状态的汇总节点：包 `report` 的 `run_summary`。 */
const summary = {
	id: "sum",
	kind: "package",
	package: "report",
	node: "run_summary",
	inputs: { run: "${{ run.state }}" },
};

describe("节点输入里的运行状态：派发时读任务的执行计划", () => {
	let cp: TestControlPlane;
	let client: pg.Client;
	let runId: string;
	let reads: Statement[];

	beforeAll(async () => {
		cp = await startTestControlPlane();
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		await publishPackage(cp, "report", "1.0.0", {
			run_summary: {
				outputs: [],
				inputs: {
					properties: { run: { type: "object", "x-sfly-type": "run_state" } },
					required: ["run"],
				},
			},
		});
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		const recording = recordStatements();
		try {
			const nodes = [{ id: "entry", kind: "entry", params: [] }, echo("a"), summary];
			runId = await api.triggerOk(
				await api.orchestrationWith({
					default_agent: "agent-a",
					nodes,
					edges: [
						{ from: "entry", to: "a", kind: "chain" },
						{ from: "a", to: "sum", kind: "chain" },
					],
					packages: { stub: "1.0.0", report: "1.0.0" },
				}),
			);
			await agent.succeed(await agent.nextAssign());
			const task = await agent.nextAssign();
			expect(task.nodeId).toBe("sum");
			reads = recording.seen.filter(readsTasksOfRuns);
		} finally {
			recording.stop();
			await agent.disconnect();
		}
		client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		await seedOtherRuns();
	}, 120_000);

	afterAll(async () => {
		await client?.end();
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

	it("引用运行状态的节点派发时读这个运行的任务的语句：走 tasks_run", async () => {
		expect(reads.length, "引擎发出的这条语句").toBeGreaterThanOrEqual(1);
		for (const statement of reads) {
			expect(statement.values, "语句的参数里有这个运行").toContain(runId);
			const { rows } = await client.query(
				`explain (format json, costs off) ${statement.text}`,
				statement.values,
			);
			const plan = (rows[0]?.["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0]?.Plan as PlanNode;
			const nodes = nodesOf(plan);
			const seqScans = nodes.filter(
				(n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "tasks",
			);
			const indexes = nodes.flatMap((n) => (n["Index Name"] ? [n["Index Name"]] : []));
			expect(seqScans, JSON.stringify(indexes)).toHaveLength(0);
			expect(indexes).toContain("tasks_run");
		}
	});
});
