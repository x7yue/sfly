// 性能测试（docs/ARCHITECTURE.md §7.6）里的三个基准测试：读取各自工具的输出，换算成报告里的数值。
// 基准测试本身不进 CI，这里只检查读取与换算。
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCriterion, readTimeit, readVitestBench } from "../perf/bench.js";
import { makeTempDir } from "./support/temp-dir.js";

describe("timeit 的结果（SDK 基准测试）", () => {
	it("每种情况各轮的单次耗时取中位数与最小值（微秒）", () => {
		const stdout = JSON.stringify({
			python: "3.12.8",
			repeat: 5,
			cases: [
				{ id: "metric", calls: 100_000, per_call_us: [3.1, 2.9, 4.5, 3.0, 3.3] },
				{ id: "labeled_metric", calls: 80_000, per_call_us: [5.2, 5.0, 5.1, 6.0, 5.5] },
			],
		});
		expect(readTimeit(`${stdout}\n`)).toEqual({
			python: "3.12.8",
			repeat: 5,
			cases: [
				{ id: "metric", calls: 100_000, medianUs: 3.1, bestUs: 2.9 },
				{ id: "labeled_metric", calls: 80_000, medianUs: 5.2, bestUs: 5.0 },
			],
		});
	});

	it("偶数轮取中间两个的平均", () => {
		const stdout = JSON.stringify({
			python: "3.13.1",
			repeat: 4,
			cases: [{ id: "metric", calls: 10, per_call_us: [4, 1, 3, 2] }],
		});
		expect(readTimeit(stdout).cases[0]?.medianUs).toBe(2.5);
	});

	it("输出不是预期的格式时报错并带上原文", () => {
		expect(() => readTimeit("Traceback (most recent call last): ...")).toThrow(/Traceback/);
		for (const cases of [[], [{ id: "metric", calls: 1, per_call_us: [] }], undefined]) {
			expect(() => readTimeit(JSON.stringify({ python: "3.12", repeat: 1, cases }))).toThrow(
				"timeit 的输出",
			);
		}
	});
});

describe("criterion 的结果（Agent 基准测试）", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
	});

	/** 按 criterion 的目录结构写一项结果：<组>/<函数>/new/{benchmark,estimates}.json。 */
	const writeBench = async (
		home: string,
		group: string,
		fn: string,
		throughput: Record<string, number> | null,
		meanNs: number,
		run = "new",
	) => {
		const dir = join(home, group, fn, run);
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "benchmark.json"),
			JSON.stringify({
				group_id: group,
				function_id: fn,
				value_str: null,
				throughput,
				full_id: `${group}/${fn}`,
				directory_name: `${group}/${fn}`,
				title: `${group}/${fn}`,
			}),
		);
		await writeFile(
			join(dir, "estimates.json"),
			JSON.stringify({
				mean: {
					confidence_interval: { confidence_level: 0.95, lower_bound: 1, upper_bound: 2 },
					point_estimate: meanNs,
					standard_error: 1,
				},
				median: {
					confidence_interval: { confidence_level: 0.95, lower_bound: 1, upper_bound: 2 },
					point_estimate: meanNs * 2,
					standard_error: 1,
				},
			}),
		);
	};

	it("每个函数一项：平均每次迭代的耗时，按吞吐量换算成每秒的元素数或字节数；只读最近一次（new）", async () => {
		const home = await makeTempDir("crit-");
		dirs.push(home);
		await writeBench(home, "merge", "merge_events", { Elements: 10_000 }, 250_000);
		await writeBench(home, "merge", "merge_events", { Elements: 10_000 }, 1, "base");
		await writeBench(home, "split", "split_short_lines", { Bytes: 1_048_576 }, 2_000_000);
		await writeBench(home, "plain", "plain", null, 40);

		expect(await readCriterion(home)).toEqual([
			{ id: "merge_events", meanNs: 250_000, perSecond: 40_000_000, unit: "elements" },
			{ id: "plain", meanNs: 40, perSecond: null, unit: null },
			{ id: "split_short_lines", meanNs: 2_000_000, perSecond: 524_288_000, unit: "bytes" },
		]);
	});

	it("目录里没有结果时返回空列表", async () => {
		const home = await makeTempDir("crit-");
		dirs.push(home);
		expect(await readCriterion(home)).toEqual([]);
		expect(await readCriterion(join(home, "missing"))).toEqual([]);
	});
});

describe("vitest bench 的结果（控制面基准测试）", () => {
	/** json 报告里的延迟统计（毫秒），只填用到的字段。 */
	const latency = (mean: number, p99: number, samplesCount: number) => ({
		mean,
		p50: mean,
		p99,
		min: mean / 2,
		max: p99 * 2,
		samplesCount,
	});
	const report = (
		assertions: Array<{ status: string; failureMessages?: string[]; benchmarks?: unknown[] }>,
	) => ({
		success: assertions.every((a) => a.status === "passed"),
		testResults: [
			{
				name: "/repo/apps/server/bench/metrics.bench.ts",
				assertionResults: assertions.map((a, i) => ({
					fullName: `test ${i}`,
					status: a.status,
					failureMessages: a.failureMessages ?? [],
					benchmarks: a.benchmarks ?? [],
				})),
			},
		],
	});

	it("每个基准一项：平均与 p99 延迟（毫秒）和样本数，按报告里的顺序", () => {
		const json = report([
			{
				status: "passed",
				benchmarks: [
					{
						name: "写入",
						tasks: [{ name: "segment_write", latency: latency(12.5, 30, 80), rank: 1 }],
					},
				],
			},
			{
				status: "passed",
				benchmarks: [
					{ name: "a", tasks: [{ name: "query_300", latency: latency(4, 9, 200), rank: 1 }] },
					{ name: "b", tasks: [{ name: "query_12", latency: latency(1.5, 3, 500), rank: 1 }] },
				],
			},
		]);
		expect(readVitestBench(json)).toEqual({
			results: [
				{ id: "segment_write", meanMs: 12.5, p99Ms: 30, samples: 80 },
				{ id: "query_300", meanMs: 4, p99Ms: 9, samples: 200 },
				{ id: "query_12", meanMs: 1.5, p99Ms: 3, samples: 500 },
			],
			failures: [],
		});
	});

	it("一个 test 失败（超时）时保留其余 test 的基准，失败信息单独列出", () => {
		const json = report([
			{ status: "passed" },
			{
				status: "passed",
				benchmarks: [{ name: "a", tasks: [{ name: "query_300", latency: latency(4, 9, 200) }] }],
			},
			{
				status: "failed",
				failureMessages: ["Error: Test timed out in 900000ms."],
			},
		]);
		expect(readVitestBench(json)).toEqual({
			results: [{ id: "query_300", meanMs: 4, p99Ms: 9, samples: 200 }],
			failures: ["test 2（failed）：Error: Test timed out in 900000ms."],
		});
	});

	it("全部失败时返回空的 results 和非空 failures，不抛出（由调用方记成出错）", () => {
		const json = report([
			{ status: "failed", failureMessages: ["Error: Test timed out in 900000ms."] },
			{ status: "failed", failureMessages: ["Error: connect ECONNREFUSED 127.0.0.1:5432"] },
		]);
		const out = readVitestBench(json);
		expect(out.results).toEqual([]);
		expect(out.failures).toHaveLength(2);
		expect(out.failures[0]).toMatch(/test 0.*timed out/s);
		expect(out.failures[1]).toMatch(/test 1.*ECONNREFUSED/s);
	});

	it("报告里没有任何基准时报错（文件没被选中或格式变了）", () => {
		expect(() => readVitestBench(report([]))).toThrow("没有基准测试结果");
		expect(() => readVitestBench({})).toThrow("没有基准测试结果");
	});
});

// 夹具来自一次真实运行（#1371）：Linux 容器（镜像 sfly-linux:d26e617630b6，4 CPU）里
// `pnpm --filter @sfly/server exec vitest bench --run --reporter=default --reporter=json
//  --outputFile.json=<路径> perf/benchmarks/control-plane.bench.ts`，vitest 5.1.0，bench 用时 401.73 秒，
// 19 个 study。vitest-bench.json.fixture 就是 --outputFile.json 写出的原文；stdout.log.fixture 是同一趟的
// 终端输出原文（带 ANSI 颜色码与容器路径）。后缀不是 .json / .log：biome 的 files.includes 没排除
// apps/server/test/fixtures，.json 会被当成 JSON 格式检查。
describe("vitest bench 的真实输出（#1371）", () => {
	const dir = join(import.meta.dirname, "fixtures/perf/control-plane-bench");
	const read = (name: string) => readFile(join(dir, name), "utf8");

	it("真报告解析得出全部 19 个 study（顺序就是清单：改名或漏一组会在这里红）", async () => {
		const report = JSON.parse(await read("vitest-bench.json.fixture"));
		const { results, failures } = readVitestBench(report);
		expect(failures).toEqual([]);
		expect(results.map((r) => r.id)).toEqual([
			"segment_write",
			"segment_write_labeled",
			"query_300",
			"query_12",
			"query_300_labeled",
			"query_300_chart_50",
			"query_300_chart_100",
			"focus_1",
			"focus_1_recent",
			"focus_60_chart_100",
			"focus_60_chart_100_recent",
			"focus_c8_1",
			"focus_c8_1_recent",
			"focus_c32_1",
			"focus_c32_1_recent",
			"focus_c8_chart_100",
			"focus_c8_chart_100_recent",
			"focus_c32_chart_100",
			"focus_c32_chart_100_recent",
		]);
		for (const r of results) {
			expect(r.meanMs, r.id).toBeGreaterThan(0);
			expect(r.p99Ms, r.id).toBeGreaterThan(0);
			expect(r.samples, r.id).toBeGreaterThan(0);
		}
	});

	it("stdout 里确实有进度行：[study] 的进行行与结束行、[focus-db] 行各至少一条", async () => {
		// 行首有 ANSI 转义，不能按行首匹配。这份夹具是真实的混杂输出，不是干净的 JSON。
		const stdout = await read("stdout.log.fixture");
		expect(stdout).toContain("[study]");
		expect(stdout).toMatch(/\[study\][^\n]*已跑 \d+ 秒/);
		expect(stdout).toMatch(/\[study\][^\n]*结束：\d+ 轮/);
		expect(stdout).toContain("[focus-db]");
	});

	it("解析走的是文件而不是 stdout：stdout 不是 JSON", async () => {
		const stdout = await read("stdout.log.fixture");
		expect(() => JSON.parse(stdout)).toThrow();
	});
});
