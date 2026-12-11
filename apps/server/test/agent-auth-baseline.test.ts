// 过渡窗口里的三种连接方式都能连（ADR 0029「迁移与过渡」，规格 #492）：配置了共享令牌、没有配置共享令牌时
// 已经登记过名字的 Agent 不带凭据、Agent 凭据。这是通用的基线，不随别的功能变化（原先在 agent-credential-required.test.ts）。
// 存储层的入口直接用。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { registerSharedAgentToken } from "../src/agents/shared-agent-token.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

describe("Agent 连接的三种方式都能连", () => {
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

	it("配置了共享令牌：带着对的令牌连上，认作共享令牌", async () => {
		await registerSharedAgentToken(database.db, clock, "s3cret");
		expect(await authenticator.authenticate("s3cret", "legacy")).toMatchObject({
			ok: true,
			auth: { kind: "shared" },
		});
	});

	it("没有配置共享令牌：已经登记过名字的 Agent 不带凭据也能连上", async () => {
		await database.pool.query(
			"insert into agents (name, project_id, info, status, registered_at, last_seen_at) values ('legacy', 'default', '{}', 'offline', now(), now())",
		);
		expect(await authenticator.authenticate(undefined, "legacy")).toMatchObject({
			ok: true,
			auth: { kind: "none" },
		});
	});

	it("Agent 凭据：项目和名字从凭据得出，认作 Agent 凭据", async () => {
		const issued = await service.issue(DEFAULT_PROJECT, "worker-1");
		expect(await authenticator.authenticate(issued.token, "worker-1")).toMatchObject({
			ok: true,
			auth: { kind: "agent" },
		});
	});
});
