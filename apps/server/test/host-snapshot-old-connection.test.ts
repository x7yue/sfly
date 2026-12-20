// 主机快照（#287）：同名的新连接顶掉旧连接之后，旧连接发来的快照不写库——库里那一份只能来自当前连接。
// 真实的竞态：旧连接的消息已经读出、还在等锁，这时新连接登记进来；这里直接调用记录入口，条件和竞态里一样。
import { create } from "@bufbuild/protobuf";
import { type HostSnapshot, HostSnapshotSchema } from "@sfly/proto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentHub } from "../src/agents/agent-hub.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { agents as agentRows } from "../src/db/schema.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const AT = "2026-01-01T00:00:00.000Z";

const snapshot = (hostname: string): HostSnapshot =>
	create(HostSnapshotSchema, { host: { hostname } });

describe("主机快照（#287）：旧连接的上报不写库", () => {
	let testDb: TestDatabase;
	let database: Database;
	let hub: AgentHub;

	const connect = (name: string) =>
		hub.attach(
			DEFAULT_PROJECT,
			name,
			{
				agent_version: "1.0.0",
				os: "linux",
				arch: "x86_64",
				slots: 1,
				installed_packages: [],
				dev_packages: [],
				capabilities: [],
				source_address: "10.0.0.1",
			},
			new AsyncQueue(),
			{ agentTimeMs: Date.parse(AT), monotonicMs: 1 },
			new Date(AT),
			{ kind: "agent", credentialId: "test-credential" },
		);

	const storedHostname = async (name: string): Promise<string | undefined> => {
		const [row] = await database.db
			.select({ snapshot: agentRows.hostSnapshot })
			.from(agentRows)
			.where(and(eq(agentRows.projectId, DEFAULT_PROJECT), eq(agentRows.name, name)));
		return row?.snapshot?.host?.hostname;
	};

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
	});
	afterEach(() => hub.closeAll());
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	it("同名新连接顶掉旧连接之后，旧连接发来的快照不写库", async () => {
		hub = new AgentHub({
			db: database.db,
			clock: new ManualClock(AT),
			mutex: new Mutex(),
			version: "1.0.0",
		});
		const old = await connect("agent-a");
		await hub.recordHostSnapshot(old, snapshot("before"));
		expect(await storedHostname("agent-a")).toBe("before");

		// 同名的新连接登记进来：旧连接被关掉，不再是这一台 Agent 的连接。
		const fresh = await connect("agent-a");
		expect(old.closed).toBe(true);

		// 旧连接迟到的快照：不覆盖库里那一份。
		await hub.recordHostSnapshot(old, snapshot("late"));
		expect(await storedHostname("agent-a")).toBe("before");

		// 当前连接的快照照常写：守卫只挡旧连接的。
		await hub.recordHostSnapshot(fresh, snapshot("fresh"));
		expect(await storedHostname("agent-a")).toBe("fresh");
	});
});
