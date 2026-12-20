// 共享令牌（`SFLY_AGENT_TOKEN`）在 #848 里一起被拒绝：启动时控制面删掉库里旧的共享令牌记录（`kind = 'shared'`），
// 按台签发的 Agent 凭据不受影响；启动环境里设了 `SFLY_AGENT_TOKEN` 由 config/env-settings 报错（见 env-settings-strings.test.ts）。
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { removeSharedAgentTokens } from "../src/agents/shared-agent-token.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { FakeAgent } from "./support/fake-agent.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("凭据哈希", () => {
	it("存 SHA-256 的小写十六进制，原值查不回", () => {
		expect(hashCredential("sfly_pat_secret")).toBe(sha256("sfly_pat_secret"));
		expect(hashCredential("sfly_pat_secret")).toMatch(/^[0-9a-f]{64}$/);
		expect(hashCredential("a")).not.toBe(hashCredential("b"));
	});
});

describe("控制面启动时删掉旧的共享令牌记录", () => {
	let testDb: TestDatabase;
	let database: Database;

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
	});
	beforeEach(async () => {
		await database.pool.query("delete from agent_credentials");
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	const credentials = async () =>
		(
			await database.pool.query(
				`select kind, project_id, agent_name, prefix, user_id, token_hash, revoked_at is not null as revoked
				from agent_credentials order by created_at, token_hash`,
			)
		).rows;
	const insertShared = async (token: string, revoked = false) => {
		await database.pool.query(
			`insert into agent_credentials (id, kind, project_id, token_hash, created_at, revoked_at)
			values ($1, 'shared', 'default', $2, now(), ${revoked ? "now()" : "null"})`,
			[randomUUID(), sha256(token)],
		);
	};

	it("删掉所有 kind = 'shared' 的记录（有效的、吊销过的都删），按台签发的 Agent 凭据不受影响；重复执行没有可删的", async () => {
		await insertShared("shared-secret");
		await insertShared("revoked-shared-secret", true);
		await database.pool.query(
			`insert into agent_credentials (id, kind, project_id, agent_name, prefix, token_hash, created_at)
			values (gen_random_uuid(), 'agent', 'default', 'agent-a', 'sfly_agt_ab12', $1, now())`,
			[sha256("agent-secret")],
		);
		expect((await credentials()).map((c) => c.kind).sort()).toEqual(["agent", "shared", "shared"]);

		expect(await removeSharedAgentTokens(database.db)).toBe(2);
		expect((await credentials()).map((c) => [c.kind, c.token_hash])).toEqual([
			["agent", sha256("agent-secret")],
		]);
		expect(await removeSharedAgentTokens(database.db)).toBe(0);
	});

	it("库里没有共享令牌时什么也不做", async () => {
		expect(await removeSharedAgentTokens(database.db)).toBe(0);
		expect(await credentials()).toEqual([]);
	});
});

describe("经控制面启动清理", () => {
	it("启动时删掉库里旧的共享令牌记录；Agent 凭据照常能连，共享令牌和不带凭据的连接被拒", async () => {
		const started: TestControlPlane[] = [];
		try {
			const cp = await startTestControlPlane();
			started.push(cp);
			const issued = await cp.current.agentCredentials.issue(DEFAULT_PROJECT, "agent-a");
			const client = new pg.Client({ connectionString: cp.database.url });
			await client.connect();
			const insertShared = async (token: string) =>
				client.query(
					`insert into agent_credentials (id, kind, project_id, token_hash, created_at)
					values ($1, 'shared', 'default', $2, now())`,
					[randomUUID(), sha256(token)],
				);
			const kinds = async () =>
				(await client.query("select kind from agent_credentials order by kind")).rows.map(
					(row) => row.kind as string,
				);
			try {
				await insertShared("startup-secret");
				expect(await kinds()).toEqual(["agent", "shared"]);

				// 重启控制面：启动时把旧的共享令牌删掉，Agent 凭据留着。
				await cp.restart();
				expect(await kinds()).toEqual(["agent"]);
			} finally {
				await client.end();
			}

			const agent = await FakeAgent.connect(cp.grpcUrl, {
				name: "agent-a",
				token: issued.token,
			});
			await agent.disconnect();
			await expect(
				FakeAgent.connect(cp.grpcUrl, { name: "agent-b", token: "startup-secret" }),
			).rejects.toThrow(/共享令牌|Agent 凭据/);
			await expect(FakeAgent.connect(cp.grpcUrl, { name: "agent-b", token: "" })).rejects.toThrow(
				/sfly agent credentials issue/,
			);
		} finally {
			await Promise.all(started.map((cp) => cp.close()));
		}
	});
});
