// 迁移 0050（#893）：存量的运行预设按场景所有版本里入口声明过 secret 的名字打上标记，包括最新版本里已经没有声明的名字；
// 只标预设里有值的，普通参数不标。
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, openDatabase } from "../src/db/database.js";
import { migrationsCopy } from "./support/migrations.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const AT = "2026-01-01T00:00:00Z";
/** 加这条迁移之前的最后一个迁移（0049）。 */
const LAST_BEFORE = 40;

const entry = (params: Array<Record<string, unknown>>) => ({
	default_agent: "agent-a",
	nodes: [{ id: "entry", kind: "entry", params }],
	edges: [],
	packages: {},
});

describe("迁移：存量的预设打上 secret 标记（#893）", () => {
	let testDb: TestDatabase;
	let before: string;
	beforeEach(async () => {
		testDb = await createTestDatabase();
		before = await migrationsCopy({ upTo: LAST_BEFORE });
	});
	afterEach(async () => {
		await testDb.drop();
		await rm(before, { recursive: true, force: true });
	});

	it("任何一个版本里声明过 secret 的名字都标上（最新版本里改成普通的、已经删掉的也算）；没有任何版本声明过的名字（源场景删掉参数后才复制出来的）保守标上；普通参数和预设里没有值的不标", async () => {
		const old = openDatabase(testDb.url, () => {}, before);
		await old.migrate();
		const scenario = randomUUID();
		await old.pool.query(
			"insert into orchestrations (id, name, project_id, head_version, created_at) values ($1, '场景', 'default', 2, $2)",
			[scenario, AT],
		);
		const version = (number: number, params: Array<Record<string, unknown>>) =>
			old.pool.query(
				"insert into orchestration_versions (id, orchestration_id, number, document, author, created_at) values ($1, $2, $3, $4, '测试', $5)",
				[randomUUID(), scenario, number, JSON.stringify(entry(params)), AT],
			);
		await version(1, [
			{ name: "token", type: "string", secret: true },
			{ name: "gone", type: "string", secret: true },
			{ name: "unused", type: "string", secret: true },
			{ name: "host", type: "string" },
		]);
		// 最新版本：token 改成了普通参数，gone 删掉了，key 是新的 secret 参数。
		await version(2, [
			{ name: "token", type: "string" },
			{ name: "key", type: "string", secret: true },
			{ name: "host", type: "string" },
		]);
		await old.pool.query(
			`insert into run_presets (id, orchestration_id, name, values, created_at, updated_at, updated_by)
			values ($1, $2, '存量', $3, $4, $4, '测试')`,
			[
				randomUUID(),
				scenario,
				JSON.stringify({ token: "t", gone: "g", key: "k", host: "h", orphan: "o" }),
				AT,
			],
		);
		await old.close();

		const current = openDatabase(testDb.url, () => {}, defaultMigrationsDir);
		await current.migrate();
		const { rows } = await current.pool.query<{ secret_params: string[] }>(
			"select secret_params from run_presets",
		);
		await current.close();
		expect(rows).toEqual([{ secret_params: ["gone", "key", "orphan", "token"] }]);
	});
});
