// 迁移 feishu_bots_per_project（#502）：飞书机器人的主键改成「项目 + 名字」，发送队列的消息记下项目。模拟旧库（只含这条迁移
// 之前的迁移），造几种历史形状的消息，再用全部迁移重新启动：回填的项目对（有运行的取运行的项目，没有运行的取机器人的项目，
// 两样都没有的归默认项目）；升级前排着队的消息照常发给对的机器人；之后别的项目可以登记同名的机器人。
import { cp as copy, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { eventually } from "./support/eventually.js";
import { type FakeFeishu, startFakeFeishu } from "./support/fake-feishu.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 按名字找，不写编号：合入时排号会变。 */
const MIGRATION = "_feishu_bots_per_project";

describe("升级：飞书机器人按项目分（主键和发送队列，#502）", () => {
	let cp: TestControlPlane;
	let feishu: FakeFeishu;
	const seqs: Record<string, number> = {};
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
		feishu = await startFakeFeishu();
		await query(
			"insert into projects (id, display_name, created_at) values ('alpha', 'alpha', now())",
		);
		for (const [name, project, token] of [
			["ops-default", "default", "tok-mig-default"],
			["ops-alpha", "alpha", "tok-mig-alpha"],
		] as const) {
			await query(
				"insert into feishu_bots (name, project_id, webhook_url, created_at) values ($1, $2, $3, now())",
				[name, project, feishu.webhookUrl(token)],
			);
		}
		// 旧主键：别的项目里同名插不进去（这条测试没有在空转）。
		await expect(
			query(
				"insert into feishu_bots (name, project_id, webhook_url, created_at) values ('ops-alpha', 'default', 'x', now())",
			),
		).rejects.toThrow(/feishu_bots_pkey/);

		const scenario = "00000000-0000-4000-8000-00000000a0a1";
		const version = "00000000-0000-4000-8000-00000000a0a2";
		const alphaRun = "00000000-0000-4000-8000-00000000a001";
		await query(
			"insert into orchestrations (id, name, project_id, head_version, created_at) values ($1, '旧场景', 'alpha', 1, now())",
			[scenario],
		);
		await query(
			"insert into orchestration_versions (id, orchestration_id, number, document, author, created_at) values ($1, $2, 1, '{}', '测试', now())",
			[version, scenario],
		);
		await query(
			`insert into runs (id, orchestration_id, orchestration_version_id, project_id, triggered_by, params, status, started_at, ended_at)
			 values ($1, $2, $3, 'alpha', '旧人', '{}', 'failed', now(), now())`,
			[alphaRun, scenario, version],
		);
		const enqueue = async (label: string, bot: string, run: string | null, status: string) => {
			const [row] = await query<{ seq: string }>(
				`insert into feishu_messages (bot_name, source, run_id, body, enqueued_at, status)
				 values ($1, 'notify', $2, $3, now(), $4) returning seq`,
				[bot, run, JSON.stringify({ msg_type: "text", content: { text: label } }), status],
			);
			seqs[label] = Number(row?.seq);
		};
		await enqueue("运行在 alpha", "ops-alpha", alphaRun, "queued");
		await enqueue("没有运行、机器人在 alpha", "ops-alpha", null, "delivered");
		await enqueue("没有运行、机器人在默认项目", "ops-default", null, "queued");
		await enqueue("没有运行、机器人已删除", "ops-gone", null, "discarded");
		await cp.restart(undefined, { migrationsDir: defaultMigrationsDir });
	});
	afterAll(async () => {
		await feishu?.close();
		await cp?.close();
	});

	it("回填的项目：有运行的取运行的项目，没有运行的取机器人的项目，两样都没有的归默认项目", async () => {
		const rows = await query<{ seq: string; project_id: string }>(
			"select seq, project_id from feishu_messages",
		);
		const projectOf = new Map(rows.map((r) => [Number(r.seq), r.project_id]));
		expect({
			运行在alpha: projectOf.get(seqs["运行在 alpha"] as number),
			机器人在alpha: projectOf.get(seqs["没有运行、机器人在 alpha"] as number),
			机器人在默认项目: projectOf.get(seqs["没有运行、机器人在默认项目"] as number),
			机器人已删除: projectOf.get(seqs["没有运行、机器人已删除"] as number),
		}).toEqual({
			运行在alpha: "alpha",
			机器人在alpha: "alpha",
			机器人在默认项目: "default",
			机器人已删除: "default",
		});
	});

	it("升级前排着队的消息照常发给对的机器人", async () => {
		await eventually(async () => {
			const paths = feishu.requests.map((r) => `${r.path} ${JSON.stringify(r.json)}`);
			expect(paths).toEqual(
				expect.arrayContaining([
					expect.stringMatching(/tok-mig-alpha .*运行在 alpha/),
					expect.stringMatching(/tok-mig-default .*没有运行、机器人在默认项目/),
				]),
			);
		});
		expect(feishu.requests).toHaveLength(2);
	});

	it("新主键：别的项目可以登记同名的机器人", async () => {
		const pk = await query<{ columns: string }>(
			`select string_agg(a.attname, ',' order by k.ord) as columns
			 from pg_constraint c
			 cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
			 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
			 where c.conrelid = 'feishu_bots'::regclass and c.contype = 'p'`,
		);
		expect(pk[0]?.columns).toBe("project_id,name");
		const res = await cp.fetch("/projects/default/feishu-bots", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "ops-alpha", webhook_url: feishu.webhookUrl("tok-mig-twin") }),
		});
		expect(res.status, await res.clone().text()).toBe(201);
	});
});
