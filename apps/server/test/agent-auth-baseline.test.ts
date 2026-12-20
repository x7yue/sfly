// Agent 连接时的身份基线（ADR 0029「迁移与过渡」，规格 #492；#848 起只有按台签发的 Agent 凭据）：Agent 凭据能连；
// 不带凭据、共享令牌（即使库里还留着旧记录）都被拒绝，说明里写明怎么签发和换成 Agent 凭据。
// 这是通用的基线，不随别的功能变化（原先在 agent-credential-required.test.ts）。存储层的入口直接用。
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { hashCredential } from "../src/auth/credential-hash.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

describe("Agent 连接只接受按台签发的 Agent 凭据", () => {
	let testDb: TestDatabase;
	let database: Database;
	let authenticator: AgentAuthenticator;
	let service: AgentCredentialService;
	const clock = new ManualClock();

	beforeEach(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		const { db } = database;
		authenticator = new AgentAuthenticator({ db, clock });
		service = new AgentCredentialService({ db, clock, onRevoked: () => {} });
	});
	afterEach(async () => {
		await database.close();
		await testDb.drop();
	});

	it("Agent 凭据：项目和名字从凭据得出，认作 Agent 凭据", async () => {
		const issued = await service.issue(DEFAULT_PROJECT, "worker-1");
		expect(await authenticator.authenticate(issued.token, "worker-1")).toMatchObject({
			ok: true,
			auth: { kind: "agent" },
		});
	});

	it("不带凭据：拒绝，说明写明怎么签发和换成 Agent 凭据（sfly agent credentials issue 或控制台 Agent 页）", async () => {
		// 已经登记过的名字也一样被拒绝：不再有「已登记的名字可以不带凭据连接」。
		await database.pool.query(
			"insert into agents (name, project_id, info, status, registered_at, last_seen_at) values ('legacy', 'default', '{}', 'offline', now(), now())",
		);
		const refused = await authenticator.authenticate(undefined, "legacy");
		expect(refused).toMatchObject({ ok: false, code: "unauthenticated" });
		expect((refused as { message: string }).message).toMatch(/sfly agent credentials issue/);
		expect((refused as { message: string }).message).toMatch(/Agent 页面/);
	});

	it("共享令牌：库里还留着旧的共享令牌记录也拒绝，说明写明怎么换成 Agent 凭据", async () => {
		const token = "shared-secret";
		await database.pool.query(
			`insert into agent_credentials (id, kind, project_id, token_hash, created_at)
			values ($1, 'shared', 'default', $2, now())`,
			[randomUUID(), hashCredential(token)],
		);
		const refused = await authenticator.authenticate(token, "legacy");
		expect(refused).toMatchObject({ ok: false, code: "unauthenticated" });
		const message = (refused as { message: string }).message;
		expect(message).toContain("共享令牌");
		expect(message).toMatch(/sfly agent credentials issue/);
		expect(message).toMatch(/Agent 页面/);
	});

	it("不认识的令牌：拒绝，说明写明怎么签发 Agent 凭据", async () => {
		const refused = await authenticator.authenticate("not-a-real-token", "legacy");
		expect(refused).toMatchObject({ ok: false, code: "unauthenticated" });
		expect((refused as { message: string }).message).toMatch(/sfly agent credentials issue/);
	});
});
