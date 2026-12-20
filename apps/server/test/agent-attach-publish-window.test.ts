// 同名 Agent 替换连接时，登记的写库和内存里的连接不是同一刻生效：`AgentHub.attach` 先在事务里写新连接的资料，
// 事务提交返回之后才 `#connections.set`（#1139）。这一段里库已经是新连接、`hub.connection()` 还是旧连接，
// 管理页的 Agent 详情（`hub.find`/`hub.list`）不能先看到新登记：它要和 `hub.connection()` 说的是同一条连接，
// 发布之后两边一起变成新登记。
// 空档只有几毫秒，用 gRPC 造不出确定的先后：这里直接把 `db.transaction` 扣在「已经提交、还没返回给 attach」的地方。
import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentAuth } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { agentEndpoint } from "../src/agents/agent-endpoint.js";
import { type AgentConnection, AgentHub, type AgentView } from "../src/agents/agent-hub.js";
import type { AgentInfo } from "../src/db/agent-schema.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { eventually } from "./support/eventually.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const NAME = "same-name";
const ref = { project: DEFAULT_PROJECT, name: NAME };
const START = "2025-03-07T00:00:00.000Z";

const OLD_INFO: AgentInfo = {
	agent_version: "1.0.0",
	os: "linux",
	arch: "x86_64",
	slots: 1,
	installed_packages: [{ name: "pkg-old", version: "1" }],
	dev_packages: [],
	capabilities: [{ name: "peer", version: 1 }],
	peer: { port: 7001, public_address: "", listen_error: "" },
	source_address: "10.0.0.1",
};

/** 同名重连的新连接：版本、端点、能力都换了，认身份的方式也从旧方式换成 Agent 凭据。 */
const NEW_INFO: AgentInfo = {
	agent_version: "1.1.0",
	os: "darwin",
	arch: "aarch64",
	slots: 2,
	installed_packages: [{ name: "pkg-new", version: "2" }],
	dev_packages: [],
	capabilities: [{ name: "serve", version: 2 }],
	peer: { port: 7002, public_address: "10.0.0.2", listen_error: "" },
	source_address: "10.0.0.2",
};

describe("同名 Agent 替换连接：提交之后、内存发布之前，管理读取和当前连接说同一条", () => {
	const clock = new ManualClock(START);
	let testDb: TestDatabase;
	let database: Database;
	let hub: AgentHub;
	let credentials: AgentCredentialService;

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({ db: database.db, clock, mutex: new Mutex(), version: "1.0.0" });
		credentials = new AgentCredentialService({ db: database.db, clock });
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	const attach = (
		info: AgentInfo,
		monotonicMs: number,
		auth: AgentAuth = { kind: "agent", credentialId: "test-credential" },
	) =>
		hub.attach(
			DEFAULT_PROJECT,
			NAME,
			info,
			new AsyncQueue(),
			{ agentTimeMs: clock.now().getTime(), monotonicMs },
			clock.now(),
			auth,
		);

	/** 管理读取里这条连接的登记：版本、端点、能力、认身份的方式。 */
	const registrationOfView = (view: AgentView | undefined) => ({
		agent_version: view?.info.agent_version,
		os: view?.info.os,
		arch: view?.info.arch,
		capabilities: view?.capabilities,
		endpoint: view?.endpoint,
		auth_kind: view?.auth_kind,
		version_mismatch: view?.version_mismatch,
	});

	/** 同一条信息从连接本身取：管理读取应当和 `hub.connection()` 说的是同一条。 */
	const registrationOfConnection = (conn: AgentConnection) => ({
		agent_version: conn.info.agent_version,
		os: conn.info.os,
		arch: conn.info.arch,
		capabilities: conn.info.capabilities ?? [],
		endpoint: agentEndpoint(conn.info),
		auth_kind: conn.auth.kind,
		version_mismatch: hub.versionMismatch(conn.info),
	});

	/** 库里这条 Agent 的登记资料（确认事务已经提交）。 */
	const storedInfo = async () =>
		(await database.pool.query("select info from agents where name = $1", [NAME])).rows[0]?.info;

	it("扣住提交与发布之间：管理视图仍是旧登记；放行后两边一起变成新登记", async () => {
		const old = await attach(OLD_INFO, 1_000);
		// 推过 Welcome 才算在线：`hub.connection()` 只认在线的连接。
		old.welcome(create(ServerMessageSchema, { body: { case: "welcome", value: {} } }), clock.now());
		expect(hub.connection(ref)).toBe(old);
		const before = await hub.find(DEFAULT_PROJECT, NAME);
		expect(registrationOfView(before)).toEqual(registrationOfConnection(old));

		const issued = await credentials.issue(DEFAULT_PROJECT, NAME);

		// 扣住这一次 attach：事务已经提交，`#connections.set` 还没跑。
		let committed: () => void = () => {};
		let release: () => void = () => {};
		const committedPromise = new Promise<void>((resolve) => {
			committed = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realTransaction = database.db.transaction.bind(database.db);
		let armed = true;
		database.db.transaction = (async (...args: unknown[]) => {
			const result = await (realTransaction as (...a: unknown[]) => Promise<unknown>)(...args);
			if (!armed) return result;
			armed = false;
			committed();
			await released;
			return result;
		}) as typeof database.db.transaction;

		const attaching = attach(NEW_INFO, 2_000, {
			kind: "agent",
			credentialId: issued.credential.id,
		});
		await committedPromise;
		// 库已经提交：新连接的资料写进去了。
		expect(await storedInfo()).toMatchObject({ agent_version: "1.1.0", os: "darwin" });

		// 还没发布：管理读取和 `hub.connection()` 说的都是旧连接。
		const held = hub.connection(ref);
		expect(held).toBe(old);
		expect(registrationOfView(await hub.find(DEFAULT_PROJECT, NAME))).toEqual(
			registrationOfConnection(old),
		);

		release();
		const fresh = await attaching;
		fresh.welcome(
			create(ServerMessageSchema, { body: { case: "welcome", value: {} } }),
			clock.now(),
		);
		expect(hub.connection(ref)).toBe(fresh);
		await eventually(async () => {
			expect(registrationOfView(await hub.find(DEFAULT_PROJECT, NAME))).toEqual(
				registrationOfConnection(fresh),
			);
		});
		// 两边确实换成了新登记，不是一直停在旧的。
		expect(registrationOfView(await hub.find(DEFAULT_PROJECT, NAME))).not.toEqual(
			registrationOfView(before),
		);
	});
});
