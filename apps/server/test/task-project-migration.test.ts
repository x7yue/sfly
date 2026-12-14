// 迁移 task_project（#502）：任务记下运行所在的项目。模拟旧库（只含这条迁移之前的迁移），在两个项目里各造一个运行和任务，
// 再用全部迁移重新启动：每个任务回填的项目等于它的运行的项目；之后组合外键挡住和运行不一致的项目（引擎写任务行时
// 取运行的项目，写错了这一条就插不进去）。
import { cp as copy, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 按名字找，不写编号：合入时排号会变。 */
const MIGRATION = "_task_project";

const ids = (project: string) => {
	const n = project === "default" ? "1" : "2";
	return {
		scenario: `00000000-0000-4000-8000-00000000a0${n}1`,
		version: `00000000-0000-4000-8000-00000000a0${n}2`,
		run: `00000000-0000-4000-8000-00000000a0${n}3`,
		chain: `00000000-0000-4000-8000-00000000a0${n}4`,
		task: `00000000-0000-4000-8000-00000000a0${n}5`,
	};
};

describe("升级：任务记下运行所在的项目（#502）", () => {
	let cp: TestControlPlane;
	const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, params)).rows as T[];
		} finally {
			await client.end();
		}
	};

	beforeAll(async () => {
		const dir = await makeTempDir("sfly-migrations-");
		await copy(defaultMigrationsDir, dir, { recursive: true });
		const journalPath = join(dir, "meta", "_journal.json");
		const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
			entries: { tag: string }[];
		};
		const at = journal.entries.findIndex((e) => e.tag.endsWith(MIGRATION));
		expect(at, `迁移日志里没有 ${MIGRATION}`).toBeGreaterThan(0);
		journal.entries = journal.entries.slice(0, at);
		await writeFile(journalPath, JSON.stringify(journal));
		cp = await startTestControlPlane({ migrationsDir: dir });
		await query(
			"insert into projects (id, display_name, created_at) values ('alpha', 'alpha', now())",
		);
		for (const project of ["default", "alpha"]) {
			const id = ids(project);
			await query(
				"insert into orchestrations (id, name, project_id, head_version, created_at) values ($1, '旧场景', $2, 1, now())",
				[id.scenario, project],
			);
			await query(
				"insert into orchestration_versions (id, orchestration_id, number, document, author, created_at) values ($1, $2, 1, '{}', '测试', now())",
				[id.version, id.scenario],
			);
			await query(
				`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at)
				 values ($1, $2, $3, $4, '旧人', '{}', 'success', now(), now())`,
				[id.run, id.scenario, id.version, project],
			);
			await query(
				`insert into chain_instances (id, run_id, chain_id, depth, params, status, started_at)
				 values ($1, $2, 'entry', 0, '{}', 'success', now())`,
				[id.chain, id.run],
			);
			await query(
				`insert into tasks (id, run_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at, started_at, ended_at)
				 values ($1, $2, $3, 'a', 1, 'agent-x', 'success', now(), now(), now())`,
				[id.task, id.run, id.chain],
			);
		}
		await cp.restart(undefined, { migrationsDir: defaultMigrationsDir });
	});
	afterAll(async () => {
		await cp?.close();
	});

	it("每个任务回填的项目等于它的运行的项目", async () => {
		for (const project of ["default", "alpha"]) {
			const [row] = await query<{ project_id: string }>(
				"select project_id from tasks where id = $1",
				[ids(project).task],
			);
			expect(row?.project_id, project).toBe(project);
		}
	});

	it("组合外键：任务的项目和运行的项目不一致时写不进去（插入、改项目都被拒绝）", async () => {
		const alpha = ids("alpha");
		// 坏数据：产品没有改任务所属项目的路径，这里试的就是库直接写进不一致的数据时约束拦下来的行为，故意不走接口。
		await expect(
			query("update tasks set project_id = 'default' where id = $1", [alpha.task]),
		).rejects.toThrow(/tasks_run_project_fk/);
		await expect(
			query(
				`insert into tasks (id, run_id, project_id, chain_instance_id, node_id, attempt, agent_name, status, queued_at)
				 values ('00000000-0000-4000-8000-00000000a0ff', $1, 'default', $2, 'b', 1, 'agent-x', 'queued', now())`,
				[alpha.run, alpha.chain],
			),
		).rejects.toThrow(/tasks_run_project_fk/);
	});
});
