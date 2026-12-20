// 连接断开时，这条连接没来得及记录的安装状态。
import { InstallState, type InstallStatus } from "@sfly/proto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentHub } from "../src/agents/agent-hub.js";
import { MAX_STATUS_COST } from "../src/agents/install-status-writer.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { agents as agentRows } from "../src/db/schema.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const AT = "2026-01-01T00:00:00.000Z";

function manualTimers() {
	const entries: Array<{ callback: () => void; cleared: boolean; fired: boolean }> = [];
	return {
		set(callback: () => void) {
			const entry = { callback, cleared: false, fired: false };
			entries.push(entry);
			return entry;
		},
		clear(handle: unknown) {
			(handle as { cleared: boolean }).cleared = true;
		},
		fireAll() {
			for (const entry of [...entries]) {
				if (entry.cleared || entry.fired) continue;
				entry.fired = true;
				entry.callback();
			}
		},
	};
}

const status = (version: string, pad = 0): InstallStatus =>
	({
		package: "pkg",
		version,
		state: InstallState.INSTALLED,
		taskId: "",
		output: "",
		installedPackages: [],
		devPackages:
			pad === 0
				? []
				: [
						{
							name: "dev",
							source: "/src",
							metadataJson: JSON.stringify({ pad: "x".repeat(pad) }),
						},
					],
	}) as unknown as InstallStatus;

const tick = async () => {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe("连接断开时没来得及记录的安装状态", () => {
	let testDb: TestDatabase;
	let database: Database;
	let hub: AgentHub;
	let timers: ReturnType<typeof manualTimers>;
	let mutex: Mutex;
	let release: (() => void) | undefined;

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
	const installed = async (name: string) => {
		const [row] = await database.db
			.select({ info: agentRows.info })
			.from(agentRows)
			.where(and(eq(agentRows.projectId, DEFAULT_PROJECT), eq(agentRows.name, name)));
		return row?.info.install?.version;
	};
	const blockWrites = () => {
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		void mutex.run(() => held);
	};
	const unblock = async () => {
		release?.();
		release = undefined;
		await tick();
	};

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
	});
	afterEach(async () => {
		await unblock();
		hub.closeAll();
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	const start = () => {
		timers = manualTimers();
		mutex = new Mutex();
		hub = new AgentHub({
			db: database.db,
			clock: new ManualClock(AT),
			mutex,
			version: "1.0.0",
			installStatusTimers: timers,
			installStatusBudgetBytes: MAX_STATUS_COST,
		});
	};

	it("其他写入还没放行时，断开的连接排队的和待写的状态已经撤掉，之后也不会写", async () => {
		start();
		const big = Math.floor(MAX_STATUS_COST * 0.6);
		const a = await connect("agent-a");
		const b = await connect("agent-b");
		const c = await connect("agent-c");
		blockWrites();
		const writingA = hub.recordInstall(a, status("a", big));
		const waitingB = hub.recordInstall(b, status("b", big));
		await tick();
		expect(hub.installStatusStats().waiting).toBe(1);
		const pendingA = hub.recordInstall(a, status("a2"));
		await tick();

		let ended = false;
		void waitingB.then(() => {
			ended = true;
		});
		b.close();
		await tick();
		expect(ended).toBe(true);
		expect(hub.installStatusStats().waiting).toBe(0);
		const before = hub.installStatusStats().retainedBytes;

		a.close();
		await tick();
		expect(hub.installStatusStats().retainedBytes).toBeLessThan(before);
		void pendingA;
		void c;

		await unblock();
		await writingA;
		timers.fireAll();
		await tick();
		expect(await installed("agent-a")).toBeUndefined();
		expect(await installed("agent-b")).toBeUndefined();
		expect(hub.installStatusStats().retainedBytes).toBe(0);
	}, 60_000);

	it("另一台 Agent 的状态仍照常记录", async () => {
		start();
		const a = await connect("agent-a");
		const c = await connect("agent-c");
		blockWrites();
		const writingA = hub.recordInstall(a, status("a"));
		const writingC = hub.recordInstall(c, status("c"));
		await tick();
		a.close();
		await unblock();
		await Promise.all([writingA, writingC]);
		expect(await installed("agent-c")).toBe("c");
		expect(await installed("agent-a")).toBeUndefined();
	}, 60_000);
});
