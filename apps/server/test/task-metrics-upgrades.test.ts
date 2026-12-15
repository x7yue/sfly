// 迁移前的指标数据（#29、#505）：旧版阶段的库结构里写下的点，升级控制面之后作为不带标签的序列照常可查，
// 之后的点接着累计；跨升级仍在执行的任务按 Agent 时间判断重复、不覆盖旧段。
// 上报与存储、单任务上限在 task-metrics.test.ts；控制面时间与 Agent 时间在 task-metrics-agent-time.test.ts（#1026）。
import { rm } from "node:fs/promises";
import { metricsApi } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { dropStartupStubs } from "./support/migrations.js";
import {
	LATER_COLUMNS,
	LATER_TABLES,
	migrationsBeforeLabels,
} from "./support/old-stage-migrations.js";
import { publishPackage } from "./support/package-archive.js";
import { at, iso, ORCHESTRATION } from "./support/task-metrics-harness.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("迁移前的指标数据", () => {
	let cp: TestControlPlane;
	let oldMigrations: string;
	const agents: FakeAgent[] = [];

	/** 旧版阶段带凭据的 `fetch`：请求都带上占位表里那个项目管理员的个人令牌。 */
	let oldHeaders: Record<string, string> = {};
	const oldPhase = () => ({
		fetch: (path: string, init: RequestInit = {}) =>
			cp.fetch(path, { ...init, headers: { ...(init.headers as object), ...oldHeaders } }),
	});
	const dropLaterColumns = async () => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			for (const [table, column] of LATER_COLUMNS) {
				await client.query(`alter table "${table}" drop column "${column}"`);
			}
			for (const [table] of LATER_TABLES) await client.query(`drop table "${table}"`);
			await client.query('drop table "project_members"');
		} finally {
			await client.end();
		}
		await dropStartupStubs(cp.database.url);
	};

	beforeEach(async () => {
		oldMigrations = await migrationsBeforeLabels();
		cp = await startTestControlPlane({ migrationsDir: oldMigrations });
		// 旧版的库里没有用户和令牌（不带凭据的请求是 401，#494）：在补上的占位表里建一个用户和他的个人令牌，
		// 旧版阶段的请求都带它（升级前占位表和它一起删掉）。
		// 用默认项目的项目管理员而不是平台管理员：平台管理员写别人的项目要记 `platform_admin_actions`，旧库里也没有。
		const accounts = new TestAccounts(cp.database.url);
		try {
			const owner = await accounts.user("old_owner");
			await accounts.member("default", owner, "project_admin");
			oldHeaders = bearer(await accounts.personalToken(owner));
		} finally {
			await accounts.close();
		}
		await publishPackage(oldPhase(), "bench", "1.0.0", {
			load: { outputs: [], metrics: [{ name: "tps", unit: "req/s", kind: "gauge" }] },
		});
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
		await rm(oldMigrations, { recursive: true, force: true });
	});

	/**
	 * 旧版控制面阶段：任务派给 Agent 后，直接按旧表结构写入它的一段点（第 firstS 秒起每秒一个，值 10、20、30；
	 * 旧数据的时间列是 Agent 时间）、摘要和任务上的点数；然后升级控制面，Agent 重新连上。
	 */
	const upgradeWithLegacyPoints = async (firstS: number) => {
		const api = new ApiClient(oldPhase());
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
		agents.push(agent);
		const runId = await api.triggerOk(await api.orchestrationWith(ORCHESTRATION));
		const task = await agent.nextAssign();

		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			await client.query(
				`create table if not exists metric_segments_20260101 partition of metric_segments
					for values from ('2026-01-01T00:00:00Z') to ('2026-01-02T00:00:00Z')
					with (toast_tuple_target = 128)`,
			);
			await client.query(
				`insert into metric_segments (run_id, task_id, metric, start_at, end_at, offsets, "values", mins, maxs,
					points, min, max, avg, last, ext)
				values ($1, $2, 'tps', $3, $4, '{0,1,2}', '{10,20,30}', '{10,20,30}', '{10,20,30}', 3, 10, 30, 20, 30, null)`,
				[runId, task.taskId, iso(firstS), iso(firstS + 2)],
			);
			await client.query(
				`insert into metric_series (task_id, run_id, metric, points, min, max, sum, last, first_at, last_at)
				values ($1, $2, 'tps', 3, 10, 30, 60, 30, $3, $4)`,
				[task.taskId, runId, iso(firstS), iso(firstS + 2)],
			);
			await client.query("update tasks set metric_points = 3 where id = $1", [task.taskId]);
		} finally {
			await client.end();
		}

		await agent.disconnect();
		agents.splice(0);
		await cp.restart(dropLaterColumns, { migrationsDir: defaultMigrationsDir });
		const again = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" }, { clock: cp.clock });
		agents.push(again);

		const summaryOf = async () => {
			const res = await cp.fetch(`/runs/${runId}/metrics/summary`);
			return metricsApi.summary.response.parse(await res.json()).tasks[0]?.metrics;
		};
		// 升级后旧版的用户和令牌随占位表删掉了，用平常的测试身份。
		const chain = (await new ApiClient(cp).run(runId)).chains[0]?.id as string;
		const params = new URLSearchParams({ chain_instance_id: chain, node_id: "load" });
		const seriesOf = async () =>
			metricsApi.series.response.parse(
				await (await cp.fetch(`/runs/${runId}/metrics/series?${params}`)).json(),
			);
		return { again, task, summaryOf, seriesOf };
	};

	it("升级控制面后作为不带标签的序列照常可查，之后的点接着累计", async () => {
		const { again, task, summaryOf, seriesOf } = await upgradeWithLegacyPoints(1);

		// 升级之前写入的数据只有 Agent 时间（原来的时间列）：控制面时间没有记录，不猜一个值（#174）。
		expect(await summaryOf()).toEqual([
			expect.objectContaining({
				points: 3,
				first_time: null,
				last_time: null,
				first_agent_time: iso(1),
				last_agent_time: iso(3),
			}),
		]);
		expect(
			(await seriesOf()).series[0]?.buckets.map((b) => [b.time, b.agent_time, b.last]),
		).toEqual([
			[null, iso(1), 10],
			[null, iso(2), 20],
			[null, iso(3), 30],
		]);

		again.metrics(task, [["tps", at(4), 40]]);
		await again.succeed(task);

		expect(await summaryOf()).toEqual([
			{
				name: "tps",
				labels: {},
				points: 4,
				min: 10,
				max: 40,
				avg: 25,
				last: 40,
				first_time: iso(1),
				last_time: iso(4),
				first_agent_time: iso(1),
				last_agent_time: iso(4),
			},
		]);
		const series = await seriesOf();
		expect(series.series.map((s) => [s.name, s.labels, s.buckets.map((b) => b.last)])).toEqual([
			["tps", {}, [10, 20, 30, 40]],
		]);
		// 旧的段仍然没有控制面时间，之后的点两种时间都有。
		expect(series.series[0]?.buckets.map((b) => [b.time, b.agent_time])).toEqual([
			[null, iso(1)],
			[null, iso(2)],
			[null, iso(3)],
			[iso(4), iso(4)],
		]);
	});

	it("跨升级仍在执行的任务：Agent 时间比控制面快时，升级后的点不因为与旧数据的 Agent 时间比较而丢弃", async () => {
		// 旧数据是 Agent 时间第 101–103 秒（Agent 比控制面快 100 秒），控制面时间没有记录。
		const { again, task, summaryOf, seriesOf } = await upgradeWithLegacyPoints(101);

		// 升级后的点：控制面时间第 4、5 秒，早于旧数据的 Agent 时间。
		const point = (cpS: number, value: number) => ({
			name: "tps",
			timeUnixS: BigInt(at(cpS + 100)),
			monotonicMs: again.monotonicAt(at(cpS) * 1000),
			value,
			min: value,
			max: value,
		});
		again.metrics(task, [point(4, 40), point(5, 50)]);
		await again.succeed(task);

		expect(await summaryOf()).toEqual([
			expect.objectContaining({
				points: 5,
				max: 50,
				last: 50,
				// 首尾时间包住新旧数据（旧数据在 Agent 时间上），默认的查询范围两边都取得到。
				first_time: iso(4),
				last_time: iso(103),
				last_agent_time: iso(105),
			}),
		]);
		expect(
			(await seriesOf()).series[0]?.buckets.map((b) => [b.time, b.agent_time, b.last]),
		).toEqual([
			[iso(4), iso(104), 40],
			[iso(5), iso(105), 50],
			[null, iso(101), 10],
			[null, iso(102), 20],
			[null, iso(103), 30],
		]);
	});

	it("跨升级后的新点正好落在旧段的起始时间上时不覆盖旧段：排到后一秒", async () => {
		// 旧段从 Agent 时间第 101 秒开始；Agent 比控制面快 100 秒，升级后第一个点的控制面时间也是第 101 秒。
		const { again, task, summaryOf, seriesOf } = await upgradeWithLegacyPoints(101);
		again.metrics(task, [
			{
				name: "tps",
				timeUnixS: BigInt(at(201)),
				monotonicMs: again.monotonicAt(at(101) * 1000),
				value: 40,
				min: 40,
				max: 40,
			},
		]);
		await again.succeed(task);

		expect(await summaryOf()).toEqual([expect.objectContaining({ points: 4, last: 40 })]);
		const buckets = (await seriesOf()).series[0]?.buckets ?? [];
		expect(buckets.reduce((n, b) => n + b.points, 0)).toBe(4);
		expect(buckets.map((b) => b.max)).toEqual(expect.arrayContaining([10, 30, 40]));
	});
});
