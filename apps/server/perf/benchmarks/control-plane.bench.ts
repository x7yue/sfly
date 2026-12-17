// 基准测试（docs/ARCHITECTURE.md §7.6）：控制面的指标分段写入与降采样查询耗时（vitest bench）。只在本地运行，不进 CI：
// `vitest run` 只选 test/**/*.test.ts，基准测试只在 `vitest bench` 下运行；`pnpm perf` 顺带运行并汇总进报告
// （perf/items/09-bench-control-plane.ts）。需要本机 PostgreSQL（与控制面测试相同，DATABASE_URL）。
//
// 单独运行：`pnpm --filter @sfly/server exec vitest bench --run perf/benchmarks/control-plane.bench.ts`
//
// 直接驱动 TaskMetrics / MetricQueries（src/metrics），不经过 gRPC 与 HTTP：测的是写入与查询本身。
// 任务、场景与节点包声明经由测试用控制面和假 Agent 正常创建（与控制面测试相同）。
//
// - segment_write：一个任务 10 个指标，按 Agent 的节奏每秒一批（每个指标一个点）接收 120 秒——
//   最后一批让 10 段同时攒满，在一个事务里整段写入（ADR 0009）；一次迭代 = 1200 个点。
// - query_300 / query_12：1 小时、10 个指标（36000 个点，全部已写库）的序列查询，分别降采样到
//   300 个桶（运行页面的默认值，段跨多个桶，要展开数组）和 12 个桶（多数段落在一个桶里，直接用段摘要）。
// - segment_write_labeled / query_300_labeled：同样的写入与 300 个桶的查询，但是 4 个带标签（pid、name）的指标
//   × 50 个进程，共 200 个序列（按进程上报的节点，例如 sfly-std 的辅助函数 monitor_processes）：一次写入迭代 = 24000 个点、
//   200 段；查询的数据是 1 小时 × 200 个序列（72 万个点）。
// - query_300_chart_50 / query_300_chart_100：同一份带标签的数据，按运行监控页的用法只查一张图表引用的指标
//   （#153）：1 个指标（50 个序列）、2 个指标（100 个序列，sfly-std 的辅助函数 monitor_processes 最大的按进程图表），300 个桶。
// - focus_*：关注项读数（resolveRunFocus）的读法，`taskSeries` 带 `recent`（每个序列另给最近 10 个点的时间，算采样间隔），
//   与不带 `recent` 的同一个查询成对出现，差值就是多读的那一次（数据都已写库，每次都要读库里最近的段）：
//   focus_1 是 10 个指标、1 个桶（只要最新值的读数），focus_60_chart_100 是一张图表的 2 个带标签指标（100 个序列）、
//   60 个桶（概览的图表）。
// - focus_c8_* / focus_c32_*：同样的两种读法，8 个、32 个并发读同一个任务（几个人同时开着概览，每 2 秒各读一次），
//   带与不带 `recent`；一次迭代 = 一批并发读，吞吐 = 并发数 / 平均耗时。延迟之外，每个组合再用 pg_stat_database
//   在前后取差，打印每次读的库访问量（`[focus-db]` 开头的几行），看带 `recent` 多给数据库添了多少负载。
//   并发读按组合拆成 8 个独立的 test（#1371），各自带超时预算：一个组合卡住或超时只丢它自己的两个数值，
//   其余 test 的数值照常写进报告（见 perf/bench.ts 与 perf/items/09-bench-control-plane.ts）。
//   诊断只跑 5 批（shape 1 仍 20 批，很便宜）：它不进报告，只用来求每次读的库访问量；总时长预期从约 630 秒降到约 470 秒。

import { create } from "@bufbuild/protobuf";
import { MetricBatchSchema } from "@sfly/proto";
import { eq, sql } from "drizzle-orm";
import { afterAll, type Bench, type BenchRunOptions, beforeAll, expect, test } from "vitest";
import { ConnectionClock } from "../../src/agents/agent-clock.js";
import { TelemetryAcks, type TelemetryTarget } from "../../src/agents/telemetry-ack.js";
import { type Database, openDatabase } from "../../src/db/database.js";
import { tasks } from "../../src/db/schema.js";
import { SAMPLE_POINTS } from "../../src/focus/focus-anomaly.js";
import { TaskLogs } from "../../src/logs/task-logs.js";
import { MetricQueries } from "../../src/metrics/metric-queries.js";
import { MetricRetention } from "../../src/metrics/metric-retention.js";
import { type MetricSource, SEGMENT_POINTS, TaskMetrics } from "../../src/metrics/task-metrics.js";
import { DEFAULT_PROJECT } from "../../src/projects/project-id.js";
import { ApiClient } from "../../test/support/api-client.js";
import { FakeAgent } from "../../test/support/fake-agent.js";
import { publishPackage } from "../../test/support/package-archive.js";
import { runSecretsOf } from "../../test/support/run-secrets.js";
import {
	startTestControlPlane,
	type TestControlPlane,
} from "../../test/support/test-control-plane.js";
import { telemetryAcksFromEnv } from "../options.js";
import { CHART_SERIES } from "../targets.js";

const AGENT = "bench-agent";
const METRICS = Array.from({ length: 10 }, (_, i) => `m${i}`);
const LABELED_METRICS = ["cpu_by_process", "rss_by_process", "fds_by_process", "io_by_process"];
const PROCESSES = Array.from({ length: 50 }, (_, p) => ({
	pid: String(1000 + p),
	name: `worker-${p}`,
}));
/** 带标签的节点每秒一批里的序列：每个指标 × 每个进程。 */
const LABELED_SERIES = LABELED_METRICS.flatMap((name) =>
	PROCESSES.map((labels) => ({ name, labels })),
);
const QUERY_SECONDS = 3600;
const RUN = { time: 3000, warmupTime: 500 };
// 带标签的变体每次迭代要几百毫秒到两秒：不按默认的至少 64 次（预热至少 16 次），跑满时间且至少 10 次（预热 2 次）即可。
const LABELED_RUN = { ...RUN, iterations: 10, warmupIterations: 2 };

interface BenchTask {
	/** 每秒一批里的序列。 */
	series: ReadonlyArray<{ name: string; labels?: Record<string, string> }>;
	taskId: string;
	attempt: number;
	runId: string;
	chainInstanceId: string;
	/** 这个任务下一批的遥测序号（#1166 A1：水位的推进要序号 > 0）。 */
	seq: bigint;
}

let cp: TestControlPlane;
let agent: FakeAgent;
let database: Database;
let metrics: TaskMetrics;
let queries: MetricQueries;
let writeTask: BenchTask;
let queryTask: BenchTask;
let labeledWriteTask: BenchTask;
let labeledQueryTask: BenchTask;
/** 当前时钟（测试控制面的手动时钟，不前进）的 Unix 秒。 */
let now: number;
/** 批次的来源：时钟与控制面一致的 Agent 连接，单调时钟读数 = Unix 毫秒。 */
let source: MetricSource;
/** perf 夹具是否声明 telemetry_acks（#1373，默认声明；环境变量 `SFLY_PERF_TELEMETRY_ACKS=0` 时不声明，与既有基线同口径）。 */
const TELEMETRY_ACKS = telemetryAcksFromEnv(process.env);

/** 遥测确认的替身（#1373）：声明了能力位，记下控制面合并回来的 ack 条数。 */
const ackTarget = () => {
	const target = {
		telemetryAcks: true,
		closed: false,
		acks: 0,
		send() {
			target.acks += 1;
		},
	};
	return target;
};
let writeAcks: ReturnType<typeof ackTarget>;
let labeledWriteAcks: ReturnType<typeof ackTarget>;

/** 一个任务在第 t 秒（Unix 秒）的一批：每个序列一个点，与 Agent 每秒发出的合并结果相同。 */
const batch = (task: BenchTask, t: number) =>
	create(MetricBatchSchema, {
		taskId: task.taskId,
		attempt: task.attempt,
		seq: ++task.seq,
		points: task.series.map(({ name, labels }, i) => {
			const value = Math.sin(t / 60 + i) * 100;
			return {
				name,
				labels,
				timeUnixS: BigInt(t),
				monotonicMs: BigInt(t * 1000),
				value,
				min: value - 1,
				max: value + 1,
			};
		}),
	});

/** 从第 from 秒起接收 seconds 秒的批次（每秒一批，按顺序）；传了 telemetry 时走声明了能力位的写入路径。 */
const ingest = async (
	task: BenchTask,
	from: number,
	seconds: number,
	telemetry?: TelemetryTarget,
) => {
	for (let t = from; t < from + seconds; t++)
		await metrics.ingest(source, batch(task, t), telemetry);
};

const startTask = async (
	api: ApiClient,
	orchestrationId: string,
	series: BenchTask["series"],
): Promise<BenchTask> => {
	const runId = await api.triggerOk(orchestrationId);
	const assign = await agent.nextAssign();
	const [row] = await database.db
		.select({ chainInstanceId: tasks.chainInstanceId })
		.from(tasks)
		.where(eq(tasks.id, assign.taskId));
	if (!row) throw new Error(`任务 ${assign.taskId} 不存在`);
	return {
		series,
		taskId: assign.taskId,
		attempt: assign.attempt,
		runId,
		chainInstanceId: row.chainInstanceId,
		seq: 0n,
	};
};

beforeAll(async () => {
	cp = await startTestControlPlane();
	const api = new ApiClient(cp);
	await publishPackage(cp, "bench", "1.0.0", {
		load: {
			outputs: [],
			metrics: METRICS.map((name) => ({ name, unit: "", kind: "gauge" as const })),
		},
		load_labeled: {
			outputs: [],
			metrics: LABELED_METRICS.map((name) => ({
				name,
				unit: "",
				kind: "gauge" as const,
				labels: ["pid", "name"],
			})),
		},
	});
	agent = await FakeAgent.connect(cp.grpcUrl, { name: AGENT });
	// 两个编排各一个节点（节点 ID 都是 load），分别用不带标签和带标签的节点类型。
	const orchestrationOf = (node: string) =>
		api.orchestrationWith({
			default_agent: AGENT,
			nodes: [
				{ id: "entry", kind: "entry" },
				{ id: "load", kind: "package", package: "bench", node },
			],
			edges: [{ from: "entry", to: "load", kind: "chain" }],
			packages: { bench: "1.0.0" },
		});
	const plain = await orchestrationOf("load");
	const labeled = await orchestrationOf("load_labeled");
	const plainSeries = METRICS.map((name) => ({ name }));
	database = openDatabase(cp.database.url, () => {});
	const retention = new MetricRetention({ db: database.db, clock: cp.clock });
	// 上限放宽：写入基准会接收几十万个点。
	const logs = new TaskLogs({
		db: database.db,
		clock: cp.clock,
		dataDir: cp.dataDir,
		runSecrets: await runSecretsOf(cp.dataDir),
		telemetry: new TelemetryAcks({ clock: cp.clock }),
	});
	metrics = new TaskMetrics({
		db: database.db,
		clock: cp.clock,
		retention,
		secrets: (runId, work) => logs.withRunSecrets(runId, work),
		limitBytes: Number.MAX_SAFE_INTEGER,
		telemetry: new TelemetryAcks({ clock: cp.clock }),
	});
	queries = new MetricQueries({ db: database.db, clock: cp.clock, metrics });
	const startedAt = cp.clock.now();
	now = Math.floor(startedAt.getTime() / 1000);
	const reading = { agentTimeMs: startedAt.getTime(), monotonicMs: startedAt.getTime() };
	source = {
		ref: { project: DEFAULT_PROJECT, name: AGENT },
		clock: new ConnectionClock(cp.clock, reading, startedAt),
	};

	writeTask = await startTask(api, plain, plainSeries);
	queryTask = await startTask(api, plain, plainSeries);
	labeledWriteTask = await startTask(api, labeled, LABELED_SERIES);
	labeledQueryTask = await startTask(api, labeled, LABELED_SERIES);
	writeAcks = ackTarget();
	labeledWriteAcks = ackTarget();
	// 查询用的数据：两天前的 1 小时，全部写库（内存里没有尚未写入的点）。
	for (const task of [queryTask, labeledQueryTask]) {
		await ingest(task, now - 2 * 86_400, QUERY_SECONDS);
		await metrics.flushTask(task.taskId);
	}
}, 600_000);

afterAll(async () => {
	await agent?.disconnect();
	await database?.close();
	await cp?.close();
});

/** 一天前起，每次迭代接着上一次的时间往后写 120 秒（同一序列的点不能重复）。 */
const segmentWrite = (task: BenchTask, telemetry: TelemetryTarget | undefined) => {
	let next = now - 86_400;
	return async () => {
		await ingest(task, next, SEGMENT_POINTS, telemetry);
		next += SEGMENT_POINTS;
	};
};

/** 声明了能力位时必须有 ack 发出；不声明的对照运行一个 ack 都不该有（#1373）。 */
const expectAcks = (target: ReturnType<typeof ackTarget>) => {
	if (TELEMETRY_ACKS)
		expect(target.acks, "声明 telemetry_acks 的写入要产生遥测确认").toBeGreaterThan(0);
	else expect(target.acks, "不声明 telemetry_acks 时没有遥测确认").toBe(0);
};

test("指标分段写入", async ({ bench }) => {
	await study(
		bench,
		"segment_write",
		segmentWrite(writeTask, TELEMETRY_ACKS ? writeAcks : undefined),
		RUN,
	);
	expectAcks(writeAcks);
});

test("带标签的指标分段写入", async ({ bench }) => {
	await study(
		bench,
		"segment_write_labeled",
		segmentWrite(labeledWriteTask, TELEMETRY_ACKS ? labeledWriteAcks : undefined),
		LABELED_RUN,
	);
	expectAcks(labeledWriteAcks);
});

/**
 * 一个任务的序列查询（`metrics` 不给时查节点的全部指标）；先核对一次数据完整：序列个数对得上，
 * 每个序列的桶里合计 3600 个点。
 */
const seriesQuery = async (
	task: BenchTask,
	checkPoints: readonly number[],
	metrics?: readonly string[],
) => {
	const query = async (points: number) => {
		const outcome = await queries.series(task.runId, {
			chain_instance_id: task.chainInstanceId,
			node_id: "load",
			points,
			...(metrics && { metrics: [...metrics] }),
		});
		if (!outcome.ok) throw new Error(outcome.message);
		return outcome.series;
	};
	const expected = metrics
		? task.series.filter((s) => metrics.includes(s.name)).length
		: task.series.length;
	for (const points of checkPoints) {
		const result = await query(points);
		if (result.series.length !== expected) {
			throw new Error(`只查到 ${result.series.length} 个序列`);
		}
		for (const s of result.series) {
			const total = s.buckets.reduce((n, b) => n + b.points, 0);
			if (total !== QUERY_SECONDS) throw new Error(`${s.name} 只查到 ${total} 个点`);
		}
	}
	return query;
};

test("降采样查询", async ({ bench }) => {
	const query = await seriesQuery(queryTask, [300, 12]);
	await study(bench, "query_300", () => query(300), RUN);
	await study(bench, "query_12", () => query(12), RUN);
});

test("带标签的降采样查询", async ({ bench }) => {
	const query = await seriesQuery(labeledQueryTask, [300]);
	await study(bench, "query_300_labeled", () => query(300), LABELED_RUN);
});

test("一张图表的带标签降采样查询", async ({ bench }) => {
	const one = await seriesQuery(labeledQueryTask, [300], LABELED_METRICS.slice(0, 1));
	// docs/ARCHITECTURE.md §7.6「运行监控页的图表」的规模：CHART_SERIES 个序列，即这么多个带标签指标 × 50 个进程。
	const two = await seriesQuery(
		labeledQueryTask,
		[300],
		LABELED_METRICS.slice(0, CHART_SERIES / PROCESSES.length),
	);
	await study(bench, "query_300_chart_50", () => one(300), LABELED_RUN);
	await study(bench, "query_300_chart_100", () => two(300), LABELED_RUN);
});

/** 一张图表引用的指标：CHART_SERIES 个序列 = 这么多个带标签指标 × 50 个进程。 */
const chart = LABELED_METRICS.slice(0, CHART_SERIES / PROCESSES.length);

/** 关注项读数的读法（resolveRunFocus）：`recent` 时每个序列另给最近 SAMPLE_POINTS 个点的时间。 */
const read = (task: BenchTask, names: readonly string[], points: number, recent: boolean) => () =>
	queries.taskSeries(
		task.taskId,
		{
			declared: names.map((name) => ({
				name,
				unit: "",
				kind: "gauge" as const,
				...(task === labeledQueryTask && { labels: ["pid", "name"] }),
			})),
			names,
			expired: false,
			points,
			...(recent && { recent: SAMPLE_POINTS }),
		},
		database.db,
	);

/** 一次性核对：每个序列都读到了最近 10 个点的时间，每秒一个（8 个并发读 test 共用，只做一次）。 */
let recentChecked: Promise<void> | undefined;
const checkRecentPoints = () =>
	(recentChecked ??= (async () => {
		for (const [task, names] of [
			[queryTask, METRICS],
			[labeledQueryTask, chart],
		] as const) {
			const { series } = await read(task, names, 1, true)();
			for (const s of series) {
				const last = s.recent.at(-1) ?? 0;
				if (s.recent.length !== SAMPLE_POINTS || last - (s.recent[0] ?? 0) !== SAMPLE_POINTS - 1) {
					throw new Error(`${s.name} 最近的点不对：${s.recent.join(",")}`);
				}
			}
		}
	})());

test("关注项读数的序列查询（带最近点的时间）", async ({ bench }) => {
	await checkRecentPoints();
	await study(bench, "focus_1", read(queryTask, METRICS, 1, false), RUN);
	await study(bench, "focus_1_recent", read(queryTask, METRICS, 1, true), RUN);
	await study(bench, "focus_60_chart_100", read(labeledQueryTask, chart, 60, false), LABELED_RUN);
	await study(
		bench,
		"focus_60_chart_100_recent",
		read(labeledQueryTask, chart, 60, true),
		LABELED_RUN,
	);
});

/** 同一时刻有 n 个读在途，共 batches 批。 */
const concurrently = (read: () => Promise<unknown>, n: number) => async () => {
	await Promise.all(Array.from({ length: n }, read));
};

/**
 * 进度行（#1371）：这一项出问题时的样子是「卡在某组 study 上直到 900 秒超时」而不是「测出来慢」，
 * 日志里必须能看出停在哪一组、已经跑了多少轮；单轮卡住时也要出声。规则：10 秒内跑完的什么都不打；
 * 跑过 10 秒的在第 10 秒打第一行，之后每 15 秒一行；结束时只有曾打过行的才打结束行（轮数、总用时）。
 * 每个 study 都经过 {@link study}，不维护名字名单，以后加新 study 自动覆盖。
 * 计时器到点就打印（不只在每轮结束后判断），unref() 后不拖住进程退出。只计数与打印，被测函数不变
 * （vitest bench 从 JSON 报告里读结果）。
 */
const PROGRESS_FIRST_MS = 10_000;
const PROGRESS_INTERVAL_MS = 15_000;

interface Progress {
	iteration: <T>(work: () => Promise<T>) => Promise<T>;
	/** 结束：清掉计时器；打过行才打结束行。 */
	end: () => void;
}

const startProgress = (name: string): Progress => {
	const startedAt = Date.now();
	let rounds = 0;
	let running = false;
	let printed = false;
	const seconds = () => Math.round((Date.now() - startedAt) / 1000);
	const tick = () => {
		printed = true;
		const current = running ? `，第 ${rounds + 1} 轮未结束` : "";
		console.log(`[study] ${name}：已跑 ${seconds()} 秒，完成 ${rounds} 轮${current}`);
		timer = setTimeout(tick, PROGRESS_INTERVAL_MS);
		timer.unref();
	};
	let timer = setTimeout(tick, PROGRESS_FIRST_MS);
	timer.unref();
	return {
		async iteration<T>(work: () => Promise<T>): Promise<T> {
			const round = rounds + 1;
			running = true;
			try {
				return await work();
			} finally {
				running = false;
				rounds = round;
			}
		},
		end() {
			clearTimeout(timer);
			if (!printed) return;
			console.log(`[study] ${name} 结束：${rounds} 轮，用时 ${seconds()} 秒`);
		},
	};
};

/** 运行一个 study 并带上进度行；名字就是报告里的 id，不改。 */
const study = async (
	bench: Bench,
	name: string,
	iteration: () => Promise<unknown>,
	options: BenchRunOptions,
) => {
	const progress = startProgress(name);
	try {
		await bench(name, () => progress.iteration(iteration)).run(options);
	} finally {
		progress.end();
	}
};

/**
 * 当前库的累计访问量（pg_stat_database）。各连接空闲时才把统计刷出来，刚刷过的连接要等 10 秒（PGSTAT_IDLE_INTERVAL）
 * 才会再刷一次：读之前等够，前面的迭代才不会算进这一段里。
 */
const dbCounters = async () => {
	await new Promise((resolve) => setTimeout(resolve, 11_000));
	const { rows } = await database.db.execute(sql`
		SELECT blks_hit + blks_read AS blocks, blks_read AS disk_blocks, tup_returned AS returned,
		       tup_fetched AS fetched, xact_commit AS xacts
		FROM pg_stat_database WHERE datname = current_database()`);
	const row = rows[0] as Record<string, string>;
	return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
};

/**
 * 并发读的 8 个组合（#1371）：每个组合一个独立的 test，各自有超时预算；一个组合超时只丢它自己的两个数值，
 * 其余 test 的数值照常保留（perf/bench.ts 读部分结果，item 09 记出错并保留数值）。
 *
 * 超时预算（第三参数）：干净时每个组合 ≈ study + 22 秒死等 + 诊断。
 * 死等共 176 秒 = 8 个组合 × 前后各一次 dbCounters() × 11 秒（PGSTAT_IDLE_INTERVAL，等库把累计统计刷出来）。
 * - shape 1 的四个组合：120_000 ms。study 约 3.5 秒（12 轮 × 几毫秒）+ 等 22 秒 + 诊断 20 批 × 4–16 毫秒 ≈ 26 秒。
 * - chart_100 × 8 并发两个组合：240_000 ms。study 约 25 秒（12 轮 × 2.1 秒）+ 等 22 秒 + 诊断 5 批 × 2.1 秒 ≈ 58 秒。
 * - chart_100 × 32 并发两个组合：480_000 ms。study 约 73 秒（12 轮 × 6.1 秒）+ 等 22 秒 + 诊断 5 批 × 6.1 秒 ≈ 125 秒。
 * 都约 4 倍余量：宿主内存紧张慢 2 倍仍在预算内。
 *
 * DB_BATCHES 只影响 [focus-db] 诊断行（不进报告）：shape 1 保持 20（很便宜）；chart_100 降到 5——
 * 5 批 × 8/32 并发 = 40/160 次读取求平均，20 批在 c32 上要 122 秒/组合。
 */
interface FocusConcurrentCase {
	name: string;
	n: 8 | 32;
	task: () => BenchTask;
	names: readonly string[];
	points: number;
	recent: boolean;
	run: BenchRunOptions;
	timeoutMs: number;
	dbBatches: number;
	/** test 名字里的形状说明。 */
	shapeText: string;
}

/** shape 1 的四个组合：study 约 3.5 秒 + 等 22 秒 + 诊断 20 批，预算 120_000 ms。 */
const SHAPES = [
	{
		id: "1",
		task: () => queryTask,
		names: METRICS,
		points: 1,
		run: RUN,
		dbBatches: 20,
		shapeText: "1 个桶",
		timeouts: { 8: 120_000, 32: 120_000 },
	},
	{
		id: "chart_100",
		task: () => labeledQueryTask,
		names: chart,
		points: 60,
		run: LABELED_RUN,
		dbBatches: 5,
		shapeText: "图表 60 个桶（2 个带标签指标 × 50 个进程）",
		timeouts: { 8: 240_000, 32: 480_000 },
	},
] as const;

const FOCUS_CONCURRENT_CASES: readonly FocusConcurrentCase[] = SHAPES.flatMap((shape) =>
	([8, 32] as const).flatMap((n) =>
		([false, true] as const).map((recent) => ({
			name: `focus_c${n}_${shape.id}${recent ? "_recent" : ""}`,
			n,
			task: shape.task,
			names: shape.names,
			points: shape.points,
			recent,
			run: shape.run,
			timeoutMs: shape.timeouts[n],
			dbBatches: shape.dbBatches,
			shapeText: shape.shapeText,
		})),
	),
);

for (const c of FOCUS_CONCURRENT_CASES) {
	test(
		`关注项读数的并发读：${c.name}（${c.n} 个并发，${c.shapeText}，${c.recent ? "带最近 10 个点的时间" : "不读最近的点"}）`,
		async ({ bench }) => {
			await checkRecentPoints();
			const batch = concurrently(read(c.task(), c.names, c.points, c.recent), c.n);
			await study(bench, c.name, batch, c.run);
			// 统计库访问量的这一段要等两轮 11 秒（PGSTAT_IDLE_INTERVAL），也用同一套进度：10 秒内不出现，之后每 15 秒一行。
			const dbProgress = startProgress(`${c.name} 的库访问量统计`);
			try {
				await dbProgress.iteration(async () => {
					const before = await dbCounters();
					for (let i = 0; i < c.dbBatches; i++) await batch();
					const after = await dbCounters();
					const per = (k: string) =>
						(((after[k] ?? 0) - (before[k] ?? 0)) / (c.n * c.dbBatches)).toFixed(1);
					console.log(
						`[focus-db] ${c.name} 每次读：访问 ${per("blocks")} 个块（读盘 ${per("disk_blocks")}），返回 ${per("returned")} 行，取 ${per("fetched")} 行，${per("xacts")} 个事务`,
					);
				});
			} finally {
				dbProgress.end();
			}
		},
		c.timeoutMs,
	);
}
