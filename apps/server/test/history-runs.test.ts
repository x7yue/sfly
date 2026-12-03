// 历史运行的后台迁移（#503）：#505 之前的运行（`LegacyRunsApi` 造出来的：参数、输出、错误、动作、进度里是原值，读取时打码）
// 在已结束、每次尝试都离开 Agent 之手之后，库里和日志文件里只剩掩码，参数里是占位符，打上「写入时打码」的标记；读出来和迁移之前
// 读取时打码的结果一样。做到一半出错时下一轮再试、失败可见，重启之后接着做完；还在跑的运行不动，满足条件之后再做。值都是假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { SecretMigrationView } from "@sfly/schema";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bearer, loginCookie, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import {
	finishedHistoryRun,
	HISTORY_DOC,
	LATE,
	publishHistoryPackages,
	storedText,
} from "./support/history-runs.js";
import { LegacyRunsApi } from "./support/legacy-run.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("历史运行的后台迁移", () => {
	let cp: TestControlPlane;
	let api: LegacyRunsApi;
	let agent: FakeAgent;
	let sql: pg.Client;
	/** 平台管理员登录的 Cookie：进度接口只认平台管理员的登录。 */
	let adminCookie: string;
	const query = async <T = Record<string, unknown>>(
		text: string,
		args: unknown[] = [],
	): Promise<T[]> => (await sql.query(text, args)).rows as T[];

	const stored = () => storedText(cp, query);
	const finishedRun = () => finishedHistoryRun(api, agent);

	/** 读出来的样子：运行视图、sa 的日志行、动作明细和摘要。 */
	const reads = async (runId: string, sa: AssignedTask) => ({
		run: await api.getJson(`/runs/${runId}`),
		// 日志只比每一行的内容：文件重写之后字节数（`size`、每行的 `offset`）变了。
		logs: (
			await api.getJson<{ lines: Array<{ offset: number }> }>(`/tasks/${sa.taskId}/logs`)
		).lines.map(({ offset: _, ...line }) => line),
		details: await api.getJson(`/tasks/${sa.taskId}/actions`),
		summary: await api.getJson(`/tasks/${sa.taskId}/actions/summary`),
	});
	const flags = async (runId: string) =>
		(
			await query<{ masked: boolean; deleted: boolean }>(
				"select masked_on_write as masked, vault_deleted_at is not null as deleted from runs where id = $1",
				[runId],
			)
		)[0];
	const progress = async () => {
		const res = await cp.fetch("/admin/secret-migration", { headers: loginCookie(adminCookie) });
		expect(res.status, await res.clone().text()).toBe(200);
		// 按契约的 schema 解析：held_by 的元素也对过（只读接口的测试里 seed 造不出非空的 held_by）。
		return SecretMigrationView.parse(await res.json());
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new LegacyRunsApi(cp);
		await publishHistoryPackages(cp);
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 }, { clock: cp.clock });
		const accounts = new TestAccounts(cp.database.url);
		adminCookie = await accounts.login(await accounts.user("history_admin", { admin: true }));
		await accounts.close();
		sql = new pg.Client({ connectionString: cp.database.url });
		await sql.connect();
	});
	afterEach(async () => {
		await sql.end();
		await agent.disconnect();
		await cp.close();
	});

	it("已结束的运行：库里和日志文件里只剩掩码，参数是占位符，打上标记；读出来和迁移之前一样", async () => {
		const { runId, sa } = await finishedRun();
		const raw = await stored();
		// 迁移之前：库里（参数、输出、错误、动作、进度、指标）和日志文件里是原文，读取时才打码。
		expect(raw).toContain(`user ${LATE} logged in`);
		expect(raw).toContain(`failed for ${LATE}`);
		const before = await reads(runId, sa);
		expect(JSON.stringify(before)).not.toContain(LATE);

		await cp.current.historyRuns.sweep();
		expect(await stored()).not.toContain(LATE);
		expect(await flags(runId)).toEqual({ masked: true, deleted: true });
		const [chain] = await query<{ params: Record<string, unknown> }>(
			"select params from chain_instances where run_id = $1 and chain_id = 'subB'",
			[runId],
		);
		expect(chain?.params).toEqual({ k: "******" });
		expect(await reads(runId, sa)).toEqual(before);
		expect(await progress()).toMatchObject({ pending: 0, failed_runs: 0, failures: 0 });
	});

	it("升级之前存下的超长进度说明（#744 之前没有上限）：读出来和迁移重写之后都不超过 512 个字符，里面的 secret 值打码", async () => {
		const { runId, sa } = await finishedRun();
		const long = `${LATE} ${"进".repeat(2000)} 尾巴`;
		await query(
			"update tasks set progress = jsonb_set(progress, '{message}', to_jsonb($1::text)) where id = $2",
			[long, sa.taskId],
		);
		const readMessage = async () => {
			const run = await api.getJson<{
				chains: Array<{
					nodes: Array<{ attempts: Array<{ progress: { message: string } | null }> }>;
				}>;
			}>(`/runs/${runId}`);
			return JSON.stringify(run).match(/"message":"([^"]*进进[^"]*)"/)?.[1];
		};
		// 读：没重写之前（库里是原文）也截到上限、打码。
		const before = await readMessage();
		expect(before, "运行视图里读得到这条进度说明").toBeDefined();
		expect(Array.from(before as string).length).toBeLessThanOrEqual(512);
		expect(before).not.toContain(LATE);
		// 重写：迁移之后库里存下的就是截过的，不会把超长的原文重新存回。
		await cp.current.historyRuns.sweep();
		const [row] = await query<{ message: string }>(
			"select progress->>'message' as message from tasks where id = $1",
			[sa.taskId],
		);
		expect(Array.from(row?.message ?? "").length).toBeLessThanOrEqual(512);
		expect(row?.message).not.toContain(LATE);
		expect(row?.message.endsWith("…")).toBe(true);
	});

	it("一个运行迁移出错：同一轮的别的运行照常做完；失败在进度里看得到，原因不含值；重启之后下一轮做完，读出来和迁移之前一样", async () => {
		const good = await finishedRun();
		const bad = await finishedRun();
		const before = await reads(bad.runId, bad.sa);
		await query(`create function refuse_mark() returns trigger language plpgsql as $$
			begin if new.id = '${bad.runId}' and new.masked_on_write then raise exception '模拟写库失败'; end if; return new; end $$`);
		await query(
			"create trigger refuse_mark before update on runs for each row execute function refuse_mark()",
		);

		await cp.current.historyRuns.sweep();
		expect(await flags(good.runId)).toEqual({ masked: true, deleted: true });
		expect(await flags(bad.runId)).toEqual({ masked: false, deleted: false });
		const failed = await progress();
		expect(failed).toMatchObject({ pending: 1, failed_runs: 1, failures: 1 });
		expect(failed.last_failure?.run_id).toBe(bad.runId);
		expect(failed.last_failure?.reason).toContain("模拟写库失败");
		expect(JSON.stringify(failed)).not.toContain(LATE);
		// 下一轮再试，仍然失败：次数加一。
		await cp.current.historyRuns.sweep();
		expect(await progress()).toMatchObject({ failed_runs: 1, failures: 2 });

		await query("drop trigger refuse_mark on runs");
		await cp.restart();
		await cp.current.historyRuns.sweep();
		expect(await flags(bad.runId)).toEqual({ masked: true, deleted: true });
		expect(await stored()).not.toContain(LATE);
		expect(await reads(bad.runId, bad.sa)).toEqual(before);
		expect(await progress()).toMatchObject({ pending: 0, failed_runs: 0, failures: 0 });
	});

	it("迁移开始时还在跑的运行不动；有尝试还没离开 Agent 之手的也不动；都满足之后才做", async () => {
		const id = await api.orchestrationWith(HISTORY_DOC);
		const runId = await api.triggerOk(id, { user: LATE });
		const first = await agent.nextAssign();
		const second = await agent.nextAssign();
		await cp.current.historyRuns.sweep();
		expect(await flags(runId)).toEqual({ masked: false, deleted: false });
		expect(await progress()).toMatchObject({ pending: 0, running: 1, held: 0 });

		await agent.succeed(second.nodeId === "b" ? second : first);
		await agent.succeed(second.nodeId === "b" ? first : second);
		await eventually(async () => expect((await api.run(runId)).ended_at).not.toBeNull());
		// 运行结束了，但有一次尝试还没记下离手（模拟 Agent 还没确认）：照样不动。
		await query(
			`update tasks set lease_expires_at = now(), released_at = null where id = (
				select t.id from tasks t join chain_instances c on c.id = t.chain_instance_id
				where c.run_id = $1 and t.agent_name is not null limit 1)`,
			[runId],
		);
		await cp.current.historyRuns.sweep();
		expect(await flags(runId)).toEqual({ masked: false, deleted: false });
		// 进度里单独数出来，写明在等哪台 Agent。
		expect(await progress()).toMatchObject({
			pending: 0,
			running: 0,
			held: 1,
			held_by: [{ project: "default", agent: "agent-a", runs: 1, online: true }],
		});

		await query(
			`update tasks set released_at = now() from chain_instances c
			where c.id = tasks.chain_instance_id and c.run_id = $1 and tasks.lease_expires_at is not null`,
			[runId],
		);
		expect(await progress()).toMatchObject({ pending: 1, running: 0, held: 0, held_by: [] });
		await cp.current.historyRuns.sweep();
		expect(await flags(runId)).toEqual({ masked: true, deleted: true });
		expect(await stored()).not.toContain(LATE);
	});

	it("迁移之后迟到的上报按副本已删除丢弃、计数，不写下原文", async () => {
		const { runId, sa } = await finishedRun();
		await cp.current.historyRuns.sweep();
		agent.logs(sa, [[3, `late ${LATE}`]]);
		agent.progress(sa, 2, 2, `late ${LATE}`);
		await eventually(async () => {
			const [row] = await query<{ n: number }>(
				"select late_reports_dropped as n from runs where id = $1",
				[runId],
			);
			expect(row?.n).toBeGreaterThan(0);
		});
		expect(await stored()).not.toContain(LATE);
	});

	it("进度只有平台管理员能看：不带凭据 401，项目成员 403", async () => {
		expect((await cp.fetch("/admin/secret-migration", { credentials: "omit" })).status).toBe(401);
		const accounts = new TestAccounts(cp.database.url);
		const member = await accounts.user("history_member");
		await accounts.member("default", member, "project_admin");
		const res = await cp.fetch("/admin/secret-migration", {
			headers: bearer(await accounts.personalToken(member)),
		});
		expect(res.status).toBe(403);
		await accounts.close();
		expect((await progress()).migrated).toBeGreaterThanOrEqual(0);
	});
});
