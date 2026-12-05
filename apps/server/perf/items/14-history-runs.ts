// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
// 负载：历史运行的后台迁移（#503，`src/secrets/history-runs.ts`）在接近真实规模的数据上要多久。
// 真实使用方大约每天一个全天运行、约 30 个节点，一年几百个运行；这里取上界：1 万个运行、20 万个任务，每个运行都声明了 secret 参数，
// 参数、输入、输出、错误里都有原值（全部都要改，最坏的情况）。分开量两件事：
// 1. 库内更新：这 1 万个运行一轮一轮做完的总耗时（不重写日志：它们的 secret 参数都在主链入口上，日志在写入时已经打过码）；
// 2. 日志重写：要重写日志的那一类运行（子流程入口声明了 secret 参数）里，一个运行有一个 100 MB 的日志文件（长节点跑 12 小时），
//    迁移它要多久、这期间控制面进程的内存最多涨多少（按流处理，不整个读进内存）。真实数据里这一类约占 1%，总耗时按个数乘。
// 在这个进程里直接调迁移（独立的数据库和数据目录），不起控制面；没有并发的上报，日志写入的顺序和运行的闸门用不到。
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { systemClock } from "../../src/clock.js";
import { openDatabase } from "../../src/db/database.js";
import { HistoryRuns } from "../../src/secrets/history-runs.js";
import { RunSecrets } from "../../src/secrets/run-secrets.js";
import { RunVaults } from "../../src/secrets/run-vault.js";
import { createTestDatabase } from "../../test/support/test-database.js";
import { definePerfItem, hard, type ItemRun } from "../item.js";

const RUNS = 10_000;
const TASKS_PER_RUN = 20;
const LOG_BYTES = 100 * 1024 * 1024;
const AT = "2026-01-01T00:00:00Z";

/** 一个场景版本：入口声明 secret 参数 token；`subflow` 时另有一个子流程入口声明 secret 参数 k（要重写日志的那一类）。 */
function documentOf(subflow: boolean) {
	const nodes: object[] = [
		{ id: "entry", kind: "entry", params: [{ name: "token", type: "string", secret: true }] },
		...Array.from({ length: TASKS_PER_RUN }, (_, i) => ({
			id: `n${i + 1}`,
			kind: "package",
			package: "stub",
			node: "echo",
		})),
	];
	const edges = nodes.slice(1).map((n, i) => ({
		from: (nodes[i] as { id: string }).id,
		to: (n as { id: string }).id,
		kind: "chain",
	}));
	if (subflow) {
		nodes.push(
			{ id: "x", kind: "async", params: { k: "${{ params.token }}" } },
			{
				id: "sub",
				kind: "subflow_entry",
				name: "S",
				params: [{ name: "k", type: "string", secret: true }],
			},
		);
		edges.push({ from: "x", to: "sub", kind: "dispatch" });
	}
	return { default_agent: "agent-a", nodes, edges, packages: { stub: "1.0.0" }, annotations: [] };
}

async function seed(client: pg.Client, version: string, scenario: string, subflow: boolean) {
	await client.query(
		"insert into orchestrations (id, project_id, name, description, head_version, created_at) values ($1, 'default', $2, '', 1, $3)",
		[scenario, subflow ? "历史运行-子流程" : "历史运行", AT],
	);
	await client.query(
		`insert into orchestration_versions (id, orchestration_id, number, document, author, created_at)
		values ($1, $2, 1, $3, '性能测试', $4)`,
		[version, scenario, JSON.stringify(documentOf(subflow)), AT],
	);
}

export default definePerfItem({
	id: "history-runs",
	title: "历史运行的后台迁移（1 万个运行、20 万个任务；一个 100 MB 日志的运行）",
	scope: null,
	needsArtifacts: false,
	async run(ctx): Promise<ItemRun> {
		const database = await createTestDatabase("sfly_perf");
		ctx.defer(() => database.drop());
		const opened = openDatabase(database.url, () => {});
		ctx.defer(() => opened.close());
		await opened.migrate();
		const client = new pg.Client({ connectionString: database.url });
		await client.connect();
		ctx.defer(() => client.end());

		ctx.log(`种 ${RUNS} 个已结束的之前的运行，每个 ${TASKS_PER_RUN} 个任务`);
		const scenario = randomUUID();
		const version = randomUUID();
		await seed(client, version, scenario, false);
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status,
				started_at, ended_at, masked_on_write)
			select gen_random_uuid(), $1, $2, 'default', '性能测试', jsonb_build_object('token', 'fake-perf-secret-' || g),
				'failed', $3, $3, false
			from generate_series(1, $4::int) g`,
			[scenario, version, AT, RUNS],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			select gen_random_uuid(), r.id, 'entry', 0, r.params, 'failed', $1, $1 from runs r`,
			[AT],
		);
		await client.query(
			`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at,
				ended_at, inputs, outputs, error_kind, error_message)
			select gen_random_uuid(), c.run_id, r.project_id, c.id, 'n' || g, 1, 'agent-a', 'failed', $1::timestamptz, $1::timestamptz,
				$1::timestamptz, jsonb_build_object('text', 'login with ' || (c.params->>'token')),
				jsonb_build_object('echo', c.params->>'token'), 'node_error', 'failed for ' || (c.params->>'token')
			from chain_instances c
			join runs r on r.id = c.run_id
			cross join generate_series(1, $2::int) g`,
			[AT, TASKS_PER_RUN],
		);

		const secrets = new RunSecrets(new RunVaults(randomBytes(32)));
		const history = new HistoryRuns({
			db: opened.db,
			clock: systemClock,
			dataDir: ctx.tmpDir,
			secrets,
			logs: { exclusive: (_ids, work) => work(), forgetRun: () => {} },
			metrics: { flushTask: async () => {} },
			onMigrated: () => {},
			onFailed: (runId, error) => {
				throw new Error(`运行 ${runId} 迁移失败：${String(error)}`);
			},
		});
		ctx.log("库内更新：一轮一轮做完");
		const started = performance.now();
		let rounds = 0;
		while ((await history.progress()).pending > 0) {
			await history.sweep();
			rounds += 1;
		}
		const dbMs = performance.now() - started;
		const [left] = (
			await client.query<{ n: number }>(
				"select count(*)::int as n from tasks where outputs::text like '%fake-perf-secret-%' or error_message like '%fake-perf-secret-%'",
			)
		).rows;

		ctx.log("日志重写：一个运行，一个 100 MB 的日志文件");
		const subScenario = randomUUID();
		const subVersion = randomUUID();
		await seed(client, subVersion, subScenario, true);
		const run = randomUUID();
		const chain = randomUUID();
		const task = randomUUID();
		const secret = "fake-perf-log-secret-5c0d";
		await client.query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status,
				started_at, ended_at, masked_on_write)
			values ($1, $2, $3, 'default', '性能测试', $4, 'success', $5, $5, false)`,
			[run, subScenario, subVersion, JSON.stringify({ token: secret }), AT],
		);
		await client.query(
			`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at, ended_at)
			values ($1, $2, 'entry', 0, $3, 'success', $4, $4), (gen_random_uuid(), $2, 'sub', 1, $5, 'success', $4, $4)`,
			[chain, run, JSON.stringify({ token: secret }), AT, JSON.stringify({ k: secret })],
		);
		const logPath = join("logs", run, `${task}.jsonl`);
		await mkdir(join(ctx.tmpDir, "logs", run), { recursive: true });
		const out = createWriteStream(join(ctx.tmpDir, logPath));
		let written = 0;
		let seq = 0;
		while (written < LOG_BYTES) {
			seq += 1;
			// 每 100 行有一行含原值，其余是普通的输出。
			const text =
				seq % 100 === 0
					? `order ${seq} placed with ${secret}`
					: `tick ${seq} price=10${seq % 997}.25 qty=${seq % 53}`;
			const row = `${JSON.stringify({ seq, time: AT, agent_time: AT, source: "stdout", level: "info", text })}\n`;
			written += Buffer.byteLength(row);
			if (!out.write(row)) await once(out, "drain");
		}
		out.end();
		await once(out, "finish");
		await client.query(
			`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at,
				ended_at, log_path, log_bytes)
			values ($1, $2, 'default', $3, 'n1', 1, 'agent-a', 'success', $4, $4, $4, $5, $6)`,
			[task, run, chain, AT, logPath, written],
		);
		global.gc?.();
		const baseline = process.memoryUsage().rss;
		let peak = baseline;
		const sampler = setInterval(() => {
			peak = Math.max(peak, process.memoryUsage().rss);
		}, 10);
		const logStarted = performance.now();
		const migrated = await history.migrate(run);
		const logMs = performance.now() - logStarted;
		clearInterval(sampler);
		peak = Math.max(peak, process.memoryUsage().rss);
		const after = (await stat(join(ctx.tmpDir, logPath))).size;

		return {
			measurements: [
				{
					id: "db_total_ms",
					label: `库内更新：${RUNS} 个运行、${RUNS * TASKS_PER_RUN} 个任务做完的总耗时（${rounds} 轮）`,
					value: Math.round(dbMs),
					unit: "ms",
				},
				{
					id: "db_left",
					label: "库内更新之后，任务的输出和错误里还留着原值的个数",
					value: left?.n ?? -1,
					unit: "个",
					check: hard("<=", 0),
				},
				{
					id: "log_100mb_ms",
					label: "日志重写：一个运行、一个 100 MB 的日志文件，迁移这个运行的耗时",
					value: Math.round(logMs),
					unit: "ms",
				},
				{
					id: "log_peak_rss_growth_mb",
					label: "日志重写期间进程常驻内存最多涨了多少",
					value: Math.round((peak - baseline) / 1048576),
					unit: "MB",
					check: hard("<=", 64),
				},
				{
					id: "log_migrated",
					label: "100 MB 日志的运行迁移了没有（1 是迁移了）",
					value: migrated && after < written ? 1 : 0,
					unit: "",
					check: hard(">=", 1),
				},
			],
			notes: [
				`日志文件 ${(written / 1048576).toFixed(1)} MB、${seq} 行，重写之后 ${(after / 1048576).toFixed(1)} MB。`,
				`真实数据里要重写日志的运行约占 1%：1 万个运行里约 100 个，按每个 100 MB 算，日志重写合计约 ${Math.round((logMs * 100) / 60_000)} 分钟（按这一个的耗时乘）。`,
			],
		};
	},
});
