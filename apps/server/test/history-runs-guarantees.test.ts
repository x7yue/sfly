// 历史运行的后台迁移（#503）第 2 轮补上的保证：指标的标签也打码（打码之后重名的序列分开）；没有声明 secret 的运行照样按令牌的格式打码；
// 读的一方在迁移提交的前后读到的不会是「原文 + 已打码的标记」；迟到的通知不会把上报的内容写进任务日志；日志重写失败重做时从同一份原文
// 打码（值是一个星号也不会越打越长），残行照样打码，留下的原文件会被删掉；0040 记下的「已离手」不算数，等 Agent 真正交还。值都是假值。
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SecretMigrationView } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { loginCookie, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import {
	finishedHistoryRun,
	LATE,
	pairPoint,
	publishHistoryPackages,
	storedText,
} from "./support/history-runs.js";
import { LegacyRunsApi } from "./support/legacy-run.js";
import { businessEvents, tapSubscriptions } from "./support/live-log-taps.js";
import { backendPid, blockedBy } from "./support/lock-waits.js";
import type { ManualClock } from "./support/manual-clock.js";
import { SseClient } from "./support/sse-client.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 令牌形状的字符串（`TOKEN_VALUE_PATTERN`）：读取时打码一律按格式盖住，没有 secret 参数的运行也一样。 */
const TOKEN = "sfly_pat_fakeHistoryToken0123456789ab";

describe("历史运行的后台迁移：第 2 轮补上的保证", () => {
	let cp: TestControlPlane;
	let api: LegacyRunsApi;
	let agent: FakeAgent;
	let sql: pg.Client;
	const query = async <T = Record<string, unknown>>(
		text: string,
		args: unknown[] = [],
	): Promise<T[]> => (await sql.query(text, args)).rows as T[];
	const stored = () => storedText(cp, query);
	const masked = async (runId: string) =>
		(await query<{ m: boolean }>("select masked_on_write as m from runs where id = $1", [runId]))[0]
			?.m;
	/** 库里哪些表（含指标的分区）的行里还有这段文字（不看日志文件）。 */
	const tablesHolding = async (text: string) => {
		const found: string[] = [];
		for (const { name } of await query<{ name: string }>(
			"select tablename as name from pg_tables where schemaname = 'public'",
		)) {
			const [hit] = await query<{ n: number }>(
				`select count(*)::int as n from "${name}" t where t::text like $1`,
				[`%${text}%`],
			);
			if ((hit?.n ?? 0) > 0) found.push(name);
		}
		return found;
	};
	/** 这个任务在这张表里的标签组合，按文字排序。 */
	const labelsIn = async (table: string, taskId: string) =>
		(
			await query<{ l: string }>(
				`select distinct labels::text as l from ${table} where task_id = $1 order by 1`,
				[taskId],
			)
		).map((r) => r.l);
	const seriesCount = (taskId: string, n: number) =>
		eventually(async () => {
			const rows = await query("select 1 from metric_series where task_id = $1", [taskId]);
			expect(rows).toHaveLength(n);
		});
	const start = async (slots = 4) => {
		cp = await startTestControlPlane({ sseHeartbeatMs: 20 });
		api = new LegacyRunsApi(cp);
		await publishHistoryPackages(cp);
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots }, { clock: cp.clock });
		sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
	};

	afterEach(async () => {
		vi.restoreAllMocks();
		await sql.end();
		await agent.disconnect();
		await cp.close();
	});

	describe("同一套控制面", () => {
		beforeEach(() => start());

		it("指标的标签也打码：摘要和原始段里没有原值；打码之后和别的序列重名的加序号分开，两个序列都还在", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			await eventually(async () => {
				const rows = await query("select 1 from metric_series where task_id = $1", [sa.taskId]);
				expect(rows).toHaveLength(2);
			});
			expect(await stored()).toContain(LATE);
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			expect(await stored()).not.toContain(LATE);
			const labels = await query<{ user: string }>(
				"select labels->>'user' as user from metric_series where task_id = $1 order by 1",
				[sa.taskId],
			);
			expect(labels.map((l) => l.user)).toEqual(["x-******", "x-******#2"]);
			const segments = await query<{ user: string }>(
				"select distinct labels->>'user' as user from metric_segments where task_id = $1 order by 1",
				[sa.taskId],
			);
			expect(segments.map((s) => s.user)).toEqual(["x-******", "x-******#2"]);
		});

		it('同一组里已有标签是 {"sfly-migrating":"0"} 的序列：临时标签对着这一组算出来，不撞主键，迁移完成', async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			await seriesCount(sa.taskId, 2);
			// 写入时只收标识符做标签键，产品今天报不出这个标签；临时标签不靠这一点。把那个不用改的序列（摘要和原始段）各复制一行、
			// 标签换成它，是第 1 个要改的序列以前用的临时标签。
			for (const table of ["metric_series", "metric_segments"]) {
				await query(
					`insert into ${table} select (jsonb_populate_record(null::${table},
						to_jsonb(t) || '{"labels": {"sfly-migrating": "0"}}'::jsonb)).*
					from ${table} t where task_id = $1 and labels->>'user' = 'x-******'`,
					[sa.taskId],
				);
			}
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			const expected = [
				'{"sfly-migrating": "0"}',
				'{"user": "x-******"}',
				'{"user": "x-******#2"}',
			];
			expect(await labelsIn("metric_series", sa.taskId)).toEqual(expected);
			expect(await labelsIn("metric_segments", sa.taskId)).toEqual(expected);
		});

		it("序号只加在打码改过的值上，没改的值不动；打码之后超过标签值的 128 个字符上限的，截掉多出的再加序号", async () => {
			const long = "q".repeat(128);
			const { runId, sa } = await finishedHistoryRun(api, agent, "q", () => [
				pairPoint("a", "x-q", 1),
				pairPoint("a", "x-******", 2),
				pairPoint("a", long, 3),
				pairPoint("a", `${"q".repeat(127)}*`, 4),
			]);
			await seriesCount(sa.taskId, 6);
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			for (const table of ["metric_series", "metric_segments"]) {
				const rows = await query<{ host: string; user: string }>(
					`select distinct labels->>'host' as host, labels->>'user' as user from ${table}
					where task_id = $1 and metric = 'pair' order by 2`,
					[sa.taskId],
				);
				expect(rows.map((r) => r.host)).toEqual(["a", "a", "a", "a"]);
				expect(rows.map((r) => r.user).sort()).toEqual(
					["*".repeat(128), `${"*".repeat(126)}#2`, "x-******", "x-******#2"].sort(),
				);
			}
		});

		it("原始段没有摘要行（保留期按运行删了摘要，段要等分区过期）：段里的标签照样打码", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			await seriesCount(sa.taskId, 2);
			// 和 `purgeRunMetrics` 一样：标记指标已过保留期、删掉摘要，原始段留着。
			await query("update runs set metrics_purged_at = now() where id = $1", [runId]);
			await query("delete from metric_series where run_id = $1", [runId]);
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			expect(await labelsIn("metric_segments", sa.taskId)).toEqual([
				'{"user": "x-******"}',
				'{"user": "x-******#2"}',
			]);
			expect(await stored()).not.toContain(LATE);
		});

		it("没有声明 secret 参数的运行：输出里的令牌迁移之前读不到，迁移之后库里也没有了，/tasks/:id/io 照样读不到", async () => {
			const id = await api.orchestrationWith({
				default_agent: "agent-a",
				nodes: [
					{ id: "entry", kind: "entry", params: [] },
					{ id: "b", kind: "package", package: "bench", node: "probe" },
				],
				edges: [{ from: "entry", to: "b", kind: "chain" }],
				packages: { bench: "1.0.0" },
			});
			const runId = await api.triggerOk(id);
			const task = await agent.nextAssign();
			await agent.succeed(task, { echo: `token=${TOKEN}` });
			await eventually(async () => expect((await api.run(runId)).ended_at).not.toBeNull());
			const io = `/tasks/${task.taskId}/io`;
			expect(await (await api.get(io)).text()).not.toContain(TOKEN);
			expect(await stored()).toContain(TOKEN);
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			expect(await stored()).not.toContain(TOKEN);
			expect(await (await api.get(io)).text()).not.toContain(TOKEN);
		});

		/**
		 * 读到一半时「迁移」提交：持锁的连接锁住链实例表，读的请求读完内容和标记、停在读链实例上；这时在持锁的事务里把这个运行改成
		 * 迁移之后的样子（原文换成掩码、打上标记）、提交，读的请求接着读完。读的一方在同一个快照里读，返回的是迁移之前的内容按迁移之前的值
		 * 打码的结果，不会把读到的原文当成已经打过码的。
		 */
		it("读到一半时迁移提交：/tasks/:id/io、动作摘要、运行视图读出来都没有原值", async () => {
			const observer = new pg.Client({ connectionString: cp.database.url });
			await observer.connect();
			try {
				// 每条路径一个新的运行：上一条的「迁移」已经把原文换掉了。
				for (const pathOf of [
					(_: string, task: string) => `/tasks/${task}/io`,
					(_: string, task: string) => `/tasks/${task}/actions/summary`,
					(run: string) => `/runs/${run}`,
				]) {
					const { runId, sa } = await finishedHistoryRun(api, agent);
					const path = pathOf(runId, sa.taskId);
					const holder = new pg.Client({ connectionString: cp.database.url });
					await holder.connect();
					try {
						const pid = await backendPid(holder);
						await holder.query("begin");
						await holder.query("lock table chain_instances in access exclusive mode");
						const pending = api.get(path);
						await expect
							.poll(() => blockedBy(observer, pid), { timeout: 10_000 })
							.toBeGreaterThanOrEqual(1);
						const swap = (column: string) => `replace(${column}::text, '${LATE}', '******')`;
						await holder.query(
							`update tasks set outputs = ${swap("outputs")}::jsonb, inputs = ${swap("inputs")}::jsonb,
								error_message = ${swap("error_message")} where run_id = $1`,
							[runId],
						);
						await holder.query(
							`update task_action_summaries set summary = ${swap("summary")}::json where task_id = $1`,
							[sa.taskId],
						);
						await holder.query(
							`update chain_instances set params = ${swap("params")}::jsonb where run_id = $1`,
							[runId],
						);
						await holder.query(
							`update runs set params = ${swap("params")}::jsonb, masked_on_write = true where id = $1`,
							[runId],
						);
						await holder.query("commit");
						const res = await pending;
						const text = await res.text();
						expect(res.status, `${path} ${text}`).toBe(200);
						expect(text, path).not.toContain(LATE);
					} finally {
						await holder.end();
					}
				}
			} finally {
				await observer.end();
			}
		});

		it("迁移之后迟到的通知：机器人没有传给这个节点，也不把上报的机器人名写进任务日志", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			agent.send({
				case: "notification",
				value: {
					taskId: sa.taskId,
					attempt: sa.attempt,
					eventJson: JSON.stringify({
						type: "notify",
						ts: Date.UTC(2026, 0, 1),
						bot: `bot-${LATE}`,
						text: "x",
					}),
				},
			});
			await eventually(async () => {
				const [row] = await query<{ n: number }>(
					"select late_reports_dropped as n from runs where id = $1",
					[runId],
				);
				expect(row?.n).toBeGreaterThan(0);
			});
			expect(await stored()).not.toContain(LATE);
		});

		it("值是一个星号：写库失败、放回原文之后重做，日志从同一份原文打码、不会越打越长；指标的标签一个改成另一个现在的标签，结果和一次做完一样", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent, "*");
			await seriesCount(sa.taskId, 2);
			const [row] = await query<{ log_path: string }>("select log_path from tasks where id = $1", [
				sa.taskId,
			]);
			const file = join(cp.dataDir, row?.log_path ?? "");
			await query(`create function refuse_mark() returns trigger language plpgsql as $$
				begin if new.id = '${runId}' and new.masked_on_write then raise exception '模拟写库失败'; end if; return new; end $$`);
			await query(
				"create trigger refuse_mark before update on runs for each row execute function refuse_mark()",
			);
			await cp.current.historyRuns.sweep();
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(false);
			expect(await labelsIn("metric_series", sa.taskId)).toEqual([
				'{"user": "x-*"}',
				'{"user": "x-******"}',
			]);
			// 失败之后放回了原文，没有留下 `.orig`。
			expect(await readFile(file, "utf8")).toContain("retry x*y");
			expect((await readdir(join(file, ".."))).filter((f) => f.endsWith(".orig"))).toEqual([]);
			await query("drop trigger refuse_mark on runs");
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			const text = await readFile(file, "utf8");
			expect(text).toContain("retry x******y");
			expect(text).not.toContain("*******");
			// 「x-*」打码之后是「x-******」，正是另一个序列现在的标签，而那个序列自己也要改（每个星号变成六个）：两步改名不撞。
			const after = [`{"user": "x-******"}`, `{"user": "x-${"*".repeat(36)}"}`];
			expect(await labelsIn("metric_series", sa.taskId)).toEqual(after);
			expect(await labelsIn("metric_segments", sa.taskId)).toEqual(after);
		});

		it("日志文件最后有一截残行（控制面写到一半崩溃）：照样打码，不卡住，迁移完成", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			const [row] = await query<{ log_path: string }>("select log_path from tasks where id = $1", [
				sa.taskId,
			]);
			const file = join(cp.dataDir, row?.log_path ?? "");
			await writeFile(file, `{"seq":9,"text":"half ${LATE}`, { flag: "a" });
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			expect(await readFile(file, "utf8")).not.toContain(LATE);
		});

		it("保留期清理处理的运行：库里照常打码；日志文件不再改写，读日志、日志流和运行摘要只显示已过期", async () => {
			const { runId, sa } = await finishedHistoryRun(api, agent);
			const [row] = await query<{ log_path: string }>("select log_path from tasks where id = $1", [
				sa.taskId,
			]);
			const file = join(cp.dataDir, row?.log_path ?? "");
			const before = await readFile(file, "utf8");
			expect(before).toContain(LATE);
			const earlier = (await cp.fetch(`/tasks/${sa.taskId}/logs`).then((r) => r.json())) as {
				lines: Array<{ seq: number }>;
			};
			const later = {
				task_id: sa.taskId,
				lines: earlier.lines.map((l) => ({ ...l, seq: l.seq + 100_000 })),
				offset: 0,
			};
			await query("update runs set purge_started_at = now() where id = $1", [runId]);
			const expectExpired = async () => {
				const taskPage = await cp.fetch(`/tasks/${sa.taskId}/logs`).then((r) => r.text());
				const runPage = await cp.fetch(`/runs/${runId}/logs`).then((r) => r.text());
				const summary = (await cp.fetch(`/runs/${runId}/summary`).then((r) => r.json())) as {
					failed_tasks: { logs: unknown }[];
				};
				expect(JSON.parse(taskPage)).toMatchObject({ expired: true, lines: [] });
				expect(JSON.parse(runPage)).toMatchObject({ expired: true, lines: [] });
				expect(summary.failed_tasks[0]?.logs).toMatchObject({ expired: true, lines: [] });
				const taps = tapSubscriptions();
				const stream = await SseClient.open(cp, `/tasks/${sa.taskId}/logs/events`);
				const empty = await stream.next("logs");
				expect(taps.has(sa.taskId)).toBe(false);
				// 之后写入的行也不推送。
				taps.publish(sa.taskId, later);
				const events = await businessEvents(stream, cp.clock as ManualClock);
				stream.close();
				expect(empty.data).toMatchObject({ lines: [] });
				expect(events).toEqual([empty]);
				for (const text of [taskPage, runPage, JSON.stringify(summary.failed_tasks)]) {
					expect(text).not.toContain(LATE);
				}
			};
			await expectExpired();
			await cp.current.historyRuns.sweep();
			expect(await masked(runId)).toBe(true);
			expect(await tablesHolding(LATE)).toEqual([]); // 库里的各个字段确实打了码
			expect(await readFile(file, "utf8")).toBe(before);
			expect((await readdir(join(file, ".."))).filter((f) => f.endsWith(".orig"))).toEqual([]);
			await expectExpired();
		});

		it("上次在提交之后、删掉原文件之前退出，留下的 .orig（里面是原文）：重启之后的第一轮删掉", async () => {
			const done = await finishedHistoryRun(api, agent);
			await cp.current.historyRuns.sweep();
			const [row] = await query<{ log_path: string }>("select log_path from tasks where id = $1", [
				done.sa.taskId,
			]);
			const leftover = `${join(cp.dataDir, row?.log_path ?? "")}.orig`;
			await writeFile(leftover, `{"seq":1,"text":"user ${LATE}"}\n`);
			await cp.restart();
			await cp.current.historyRuns.sweep();
			await expect(readFile(leftover)).rejects.toThrow(expect.objectContaining({ code: "ENOENT" }));
			expect(await stored()).not.toContain(LATE);
		});
	});

	it("0040 记下的「已离手」不算数：升级之后要等 Agent 重连时 Hello 没再列出这次尝试，才迁移", async () => {
		await start();
		const { runId } = await finishedHistoryRun(api, agent);
		// 升级之前的样子：0040 把派发过的尝试都记成了已离手（这次 Agent 确实交还了，但控制面分不出来）。
		await query(
			"update tasks set released_at = coalesce(ended_at, queued_at) where run_id = $1 and lease_expires_at is not null",
			[runId],
		);
		await agent.disconnect();
		// 升级：停机期间执行迁移 0051 的 SQL（测试库已经按全部迁移建好，这里单独再执行一遍它，等于从一个还没有这条迁移的库升级上来）。
		const upgrade = await readFile(join(defaultMigrationsDir, "0051_history_releases.sql"), "utf8");
		await cp.restart(async () => {
			await query(upgrade);
		});
		// 升级（0051）撤回了这些标记：Agent 还没重连，不知道它交没交还，不迁移。
		await cp.current.historyRuns.sweep();
		expect(await masked(runId)).toBe(false);
		// Agent 重连，Hello 里没有这些尝试：记下离手，下一轮迁移。
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
		await eventually(async () => {
			const [row] = await query<{ n: number }>(
				"select count(*)::int as n from tasks where run_id = $1 and lease_expires_at is not null and released_at is null",
				[runId],
			);
			expect(row?.n).toBe(0);
		});
		await cp.current.historyRuns.sweep();
		expect(await masked(runId)).toBe(true);
		expect(await stored()).not.toContain(LATE);
	});

	it("撤回的「已离手」只影响迁移的时机：不占 Agent 的槽位、不挡派发、不重发取消；进度里写明在等哪台 Agent", async () => {
		await start(2);
		const { runId } = await finishedHistoryRun(api, agent);
		// 0051 撤回之后的样子：两次尝试都还没记下离手（Agent 没重连、结果也没再 Ack）。
		await query(
			"update tasks set released_at = null where run_id = $1 and lease_expires_at is not null",
			[runId],
		);
		const id = await api.orchestrationWith({
			default_agent: "agent-a",
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: "p", kind: "package", package: "bench", node: "probe" },
			],
			edges: [{ from: "entry", to: "p", kind: "chain" }],
			packages: { bench: "1.0.0" },
		});
		// 两个新运行，各一个任务：两个槽位都要用上。
		await api.triggerOk(id);
		await api.triggerOk(id);
		// 两个槽位都派得出去：旧运行那两次尝试不算占着槽位；也没有给它们重发取消。
		const tasks = [await agent.nextAssign(), await agent.nextAssign()];
		expect(tasks.map((t) => t.nodeId)).toEqual(["p", "p"]);
		await agent.expectNoCancel();
		await cp.current.historyRuns.sweep();
		expect(await masked(runId)).toBe(false);
		const accounts = new TestAccounts(cp.database.url);
		const cookie = await accounts.login(await accounts.user("guarantee_admin", { admin: true }));
		await accounts.close();
		const res = await cp.fetch("/admin/secret-migration", { headers: loginCookie(cookie) });
		expect(SecretMigrationView.parse(await res.json())).toMatchObject({
			pending: 0,
			held: 1,
			held_by: [{ project: "default", agent: "agent-a", runs: 1, online: true }],
		});
		for (const t of tasks) await agent.succeed(t);
		// Agent 重连，Hello 里没有旧运行的尝试：记下离手，下一轮迁移。
		await agent.disconnect();
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 2 }, { clock: cp.clock });
		await eventually(async () => {
			const [row] = await query<{ n: number }>(
				"select count(*)::int as n from tasks where run_id = $1 and released_at is null and lease_expires_at is not null",
				[runId],
			);
			expect(row?.n).toBe(0);
		});
		await cp.current.historyRuns.sweep();
		expect(await masked(runId)).toBe(true);
	});
});
