// Agent 上报的安装状态的记录。
import { create } from "@bufbuild/protobuf";
import {
	AgentUpdateSchema,
	AgentUpdateState,
	InstallState,
	InstallStatusSchema,
} from "@sfly/proto";
import { type AgentView, agentsApi } from "@sfly/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentHub, CONNECTION_INFO_MAX_BYTES } from "../src/agents/agent-hub.js";
import { INSTALL_STATUS_MIN_INTERVAL_MS } from "../src/agents/install-status-writer.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { type AgentInfo, agents as agentRows } from "../src/db/schema.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

function manualTimers() {
	const pending: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
	return {
		pending,
		set(callback: () => void, ms: number) {
			const entry = { callback, ms, cleared: false };
			pending.push(entry);
			return entry;
		},
		clear(handle: unknown) {
			(handle as { cleared: boolean }).cleared = true;
		},
		fire(index: number) {
			const entry = pending[index];
			if (entry && !entry.cleared) entry.callback();
		},
	};
}

describe("Agent 的安装状态", () => {
	let cp: TestControlPlane;
	let timers: ReturnType<typeof manualTimers>;
	const agents: FakeAgent[] = [];

	const connect = async (name = "agent-a") => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name, slots: 4 }, { clock: cp.clock });
		agents.push(agent);
		return agent;
	};
	const install = (
		agent: FakeAgent,
		state: InstallState,
		extra: { version?: string; installed?: Array<{ name: string; version: string }> } = {},
	) =>
		agent.send({
			case: "install",
			value: {
				package: "stub",
				version: extra.version ?? "1.0.0",
				state,
				installedPackages: extra.installed ?? [],
			},
		});
	const view = async (name = "agent-a"): Promise<AgentView | undefined> => {
		const { agents: listed } = agentsApi.list.response.parse(
			await (await cp.fetch("/projects/default/agents")).json(),
		);
		return listed.find((a) => a.name === name);
	};

	beforeEach(async () => {
		timers = manualTimers();
		cp = await startTestControlPlane({ installStatusTimers: timers });
	});
	afterEach(async () => {
		await Promise.all(agents.splice(0).map((a) => a.disconnect()));
		await cp.close();
	});

	it("第一条马上记下来", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		expect((await view())?.install).toMatchObject({ package: "stub", state: "installing" });
		expect(timers.pending).toHaveLength(1);
		expect(timers.pending[0]?.ms).toBe(INSTALL_STATUS_MIN_INTERVAL_MS);
	});

	it("连续上报的安装状态合并成最后一条记录", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		install(agent, InstallState.INSTALLING, { version: "1.0.1" });
		install(agent, InstallState.INSTALLED, {
			version: "1.0.2",
			installed: [{ name: "stub", version: "1.0.2" }],
		});
		await agent.sync();
		// 库里还是第一条。
		expect((await view())?.install).toMatchObject({ version: "1.0.0", state: "installing" });

		timers.fire(0);
		await eventually(async () =>
			expect((await view())?.install).toMatchObject({ version: "1.0.2", state: "installed" }),
		);
		expect((await view())?.installed_packages).toEqual([{ name: "stub", version: "1.0.2" }]);
	});

	it("没有新的上报时不再记录，之后的上报又马上记下来", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		timers.fire(0);
		expect(timers.pending).toHaveLength(1);

		install(agent, InstallState.FAILED);
		await agent.sync();
		await eventually(async () => expect((await view())?.install?.state).toBe("failed"));
	});

	it("内容和上一次记下的相同时不重复记录", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		timers.fire(0);

		// 同样的内容不再记录。
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		expect(timers.pending).toHaveLength(1);
		expect((await view())?.install?.state).toBe("installing");
	});

	it("连续上报的内容和已经记下的相同时不重复记录", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		install(agent, InstallState.INSTALLED);
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		timers.fire(0);
		await agent.sync();
		expect((await view())?.install?.state).toBe("installing");
		expect(timers.pending).toHaveLength(1);
	});

	it("不同的 Agent 各自合并，互不影响", async () => {
		const a = await connect("agent-a");
		const b = await connect("agent-b");
		install(a, InstallState.INSTALLING);
		install(b, InstallState.FAILED);
		await a.sync();
		await b.sync();
		expect((await view("agent-a"))?.install?.state).toBe("installing");
		expect((await view("agent-b"))?.install?.state).toBe("failed");
		expect(timers.pending).toHaveLength(2);
	});

	it("连接结束之后，没来得及记录的上报不再记录", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		install(agent, InstallState.INSTALLED);
		await agent.sync();
		await agent.disconnect();
		await eventually(async () => expect((await view())?.status).toBe("offline"));
		expect(timers.pending[0]?.cleared).toBe(true);
		timers.fire(0);
		expect((await view())?.install?.state).toBe("installing");
	});

	it("同名的新连接替换旧连接之后，旧连接没来得及记录的上报不再记录", async () => {
		const first = await connect();
		install(first, InstallState.INSTALLING);
		install(first, InstallState.INSTALLED);
		await first.sync();
		const second = await connect();
		await second.sync();
		await eventually(() => expect(timers.pending[0]?.cleared).toBe(true));
		expect((await view())?.install?.state).not.toBe("installed");
	});

	it("控制面关闭时，没来得及记录的上报都不再记录", async () => {
		const agent = await connect();
		install(agent, InstallState.INSTALLING);
		await agent.sync();
		await cp.close();
		expect(timers.pending.every((t) => t.cleared)).toBe(true);
	});
});

describe("Agent 上报的各项信息", () => {
	const AT = "2026-01-01T00:00:00.000Z";
	let testDb: TestDatabase;
	let database: Database;
	let hub: AgentHub;

	const stored = async (name: string): Promise<AgentInfo | undefined> => {
		const [row] = await database.db
			.select({ info: agentRows.info })
			.from(agentRows)
			.where(and(eq(agentRows.projectId, DEFAULT_PROJECT), eq(agentRows.name, name)));
		return row?.info;
	};

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({
			db: database.db,
			clock: new ManualClock(AT),
			mutex: new Mutex(),
			version: "1.0.0",
		});
	});
	afterAll(async () => {
		hub.closeAll();
		await database.close();
		await testDb.drop();
	});

	it("很多 Agent 上报很长的节点包清单时，清单、更新状态、能力和端口都完整记下，互不覆盖", async () => {
		// 1188-I7
		const pad = "x".repeat(CONNECTION_INFO_MAX_BYTES);
		const update = { state: "downloading", remaining_tasks: 2, reason: "正在下载" } as const;
		const connections = [];
		for (let i = 0; i < 50; i++) {
			const name = `agent-${i}`;
			const capabilities = [{ name: "peer", version: 1 }];
			const peer = { port: 7000 + i, public_address: "", listen_error: "" };
			const hello: AgentInfo = {
				// 旧版本的 Agent：开发包清单仍由 Hello / InstallStatus 带上来（#1215 的新方案改由 DevPackages 单独上报）。
				agent_version: "0.9.0",
				os: "linux",
				arch: "x86_64",
				slots: 4,
				installed_packages: [{ name: `hello-${i}`, version: "1" }],
				dev_packages: [{ name: `dev-${i}`, source: "/src", metadata: { pad } }],
				capabilities,
				peer,
				source_address: "10.0.0.1",
			};
			const conn = await hub.attach(
				DEFAULT_PROJECT,
				name,
				hello,
				new AsyncQueue(),
				{
					agentTimeMs: Date.parse(AT),
					monotonicMs: 1,
				},
				new Date(AT),
				{ kind: "agent", credentialId: "test-credential" },
			);
			await hub.recordUpdate(
				conn,
				create(AgentUpdateSchema, {
					state: AgentUpdateState.DOWNLOADING,
					remainingTasks: update.remaining_tasks,
					reason: update.reason,
				}),
			);
			expect(await stored(name)).toMatchObject({
				installed_packages: hello.installed_packages,
				dev_packages: hello.dev_packages,
				update,
			});

			await hub.recordInstall(
				conn,
				create(InstallStatusSchema, {
					package: `installed-${i}`,
					version: "2",
					state: InstallState.INSTALLED,
					installedPackages: [{ name: `installed-${i}`, version: "2" }],
					devPackages: [
						{ name: `dev-${i}`, source: "/src", metadataJson: JSON.stringify({ pad, mark: i }) },
					],
				}),
			);
			const install = { package: `installed-${i}`, version: "2", state: "installed", task_id: "" };
			expect(await stored(name)).toEqual({
				...hello,
				installed_packages: [{ name: `installed-${i}`, version: "2" }],
				dev_packages: [{ name: `dev-${i}`, source: "/src", metadata: { pad, mark: i } }],
				dev_packages_reported_at: expect.any(String),
				install,
				update,
			});
			expect(conn.info).toMatchObject({ install, update, capabilities, peer });
			connections.push(conn);
		}

		let total = 0;
		for (const conn of connections) {
			expect(Object.keys(conn.info)).not.toContain("installed_packages");
			expect(Object.keys(conn.info)).not.toContain("dev_packages");
			expect(Object.keys(conn.info)).not.toContain("dev_packages_reported_at");
			const bytes = Buffer.byteLength(JSON.stringify(conn.info));
			expect(bytes).toBeLessThanOrEqual(CONNECTION_INFO_MAX_BYTES);
			total += bytes;
		}
		expect(total).toBeLessThanOrEqual(connections.length * CONNECTION_INFO_MAX_BYTES);
	}, 120_000);
});
