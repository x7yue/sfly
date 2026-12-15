// 读取时打码的值集合在调用方的快照里取（`TaskLogs.readSecretsIn`，动作摘要和明细在 `inSnapshot` 里调它，#503）。运行绑定版本的
// 文档缓存没命中时，原来另用连接池读（#455 第 1 项第 1 步的清单里的一处），现在用调用方的事务读：版本的文档提交之后不再改，
// 读到的一样；快照事务里不再另拿一条连接。
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TelemetryAcks } from "../src/agents/telemetry-ack.js";
import { type Database, inSnapshot, openDatabase } from "../src/db/database.js";
import { TaskLogs } from "../src/logs/task-logs.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { runSecretsOf } from "./support/run-secrets.js";
import { singleConnection } from "./support/single-connection.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const TOKEN = "fake-token-readsecretsin-7c";

describe("读取时打码的值集合在调用方的快照里取，文档缓存没命中也不另拿连接", () => {
	let cp: TestControlPlane;
	let database: Database;
	let agent: FakeAgent;
	let runId: string;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		database = openDatabase(cp.database.url, () => {});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		const id = await api.orchestrationWith({
			default_agent: "agent-a",
			nodes: [
				{
					id: "entry",
					kind: "entry",
					params: [{ name: "token", type: "string", required: true, secret: true }],
				},
				{
					id: "a",
					kind: "package",
					package: "stub",
					node: "echo",
					inputs: { text: "${{ params.token }}" },
				},
			],
			edges: [{ from: "entry", to: "a", kind: "chain" }],
			packages: { stub: "1.0.0" },
		});
		runId = await api.triggerOk(id, { token: TOKEN });
		// 模拟升级前开始的运行：读取时才打码，库里存的是原值。
		await database.db.execute(sql`update runs set masked_on_write = false where id = ${runId}`);
		await database.db.execute(
			sql`update chain_instances set params = ${JSON.stringify({ token: TOKEN })}::jsonb where run_id = ${runId}`,
		);
	});
	afterEach(async () => {
		await agent.disconnect();
		await database.close();
		await cp.close();
	});

	it("新的 TaskLogs（缓存是空的）在快照里取：拿到运行的 secret 值，没有在事务里向连接池要连接", async () => {
		const logs = new TaskLogs({
			db: database.db,
			clock: cp.clock,
			dataDir: cp.dataDir,
			runSecrets: await runSecretsOf(cp.dataDir),
			telemetry: new TelemetryAcks({ clock: cp.clock }),
		});
		const secrets = await inSnapshot(database.db, (tx) => logs.readSecretsIn(tx, runId));
		expect(secrets.mask(`token=${TOKEN}`)).not.toContain(TOKEN);
	});

	it("只有一个连接的连接池上也取得到（快照占着唯一的连接）", async () => {
		const single = singleConnection(cp.database.url);
		try {
			const logs = new TaskLogs({
				db: single.db,
				clock: cp.clock,
				dataDir: cp.dataDir,
				runSecrets: await runSecretsOf(cp.dataDir),
				telemetry: new TelemetryAcks({ clock: cp.clock }),
			});
			const secrets = await inSnapshot(single.db, (tx) => logs.readSecretsIn(tx, runId));
			expect(secrets.mask(`token=${TOKEN}`)).not.toContain(TOKEN);
		} finally {
			await single.end();
		}
	});
});
