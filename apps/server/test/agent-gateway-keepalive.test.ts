// Agent 网关的连接保活：真实的 AgentHub 和数据库、真实的 h2c 连接。
// 静默中断（对端不再应答、也没有任何错误）的连接被控制面发现并走断线路径；应答正常的沉默连接不动；
// 握手时限和保活各管各的；同名的新连接不被旧连接迟到的超时波及；探测期间的长时间无响应不算探测失败；
// 观测随网关启动和关闭。
import { connect as connectHttp2 } from "node:http2";
import { createServer } from "node:net";
import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { AgentHub } from "../src/agents/agent-hub.js";
import { connectionBlock } from "../src/agents/dispatch-gate.js";
import { openDatabase } from "../src/db/database.js";
import {
	type AgentGatewayServer,
	type HandshakeTimers,
	startAgentGateway,
} from "../src/gateway/agent-gateway.js";
import { type KeepaliveClock, realKeepaliveClock } from "../src/gateway/probe-timing.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { Mutex } from "../src/util/mutex.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent, registerCredentialIssuer } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { ManualKeepaliveClock, ScriptedTiming } from "./support/manual-keepalive-clock.js";
import { type SilentProxy, startSilentProxy } from "./support/silent-proxy.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const INTERVAL_MS = 150;
const TIMEOUT_MS = 300;

/** 数探测间隔定时器被设了多少次，再交给真实的时钟。 */
function countingClock(intervalMs: number) {
	const counter = { rounds: 0 };
	const clock: KeepaliveClock = {
		now: () => realKeepaliveClock.now(),
		set: (callback, ms) => {
			if (ms === intervalMs) counter.rounds++;
			return realKeepaliveClock.set(callback, ms);
		},
		clear: (handle) => realKeepaliveClock.clear(handle),
	};
	return { clock, counter };
}

describe("Agent 网关的连接保活", () => {
	const clock = new ManualClock("2025-03-07T00:00:00.000Z");
	let testDb: TestDatabase;
	let database: ReturnType<typeof openDatabase>;
	let hub: AgentHub;
	let authenticator: AgentAuthenticator;
	let credentials: AgentCredentialService;

	const cleanups: Array<() => Promise<void> | void> = [];
	const ref = (name: string) => ({ project: DEFAULT_PROJECT, name });
	const statusOf = async (name: string) => (await hub.find(DEFAULT_PROJECT, name))?.status;

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({ db: database.db, clock, mutex: new Mutex(), version: "1.0.0" });
		authenticator = new AgentAuthenticator({ db: database.db, clock });
		credentials = new AgentCredentialService({ db: database.db, clock });
	});
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	/** 起一个网关，登记签发办法（假 Agent 按这个地址取凭据），测试结束时关掉。 */
	async function startGateway(options: Partial<Parameters<typeof startAgentGateway>[0]> = {}) {
		const destroyed: string[] = [];
		const gateway: AgentGatewayServer = await startAgentGateway({
			host: "127.0.0.1",
			port: 0,
			hub,
			authenticator,
			onKeepaliveDestroyed: ({ source }) => destroyed.push(source),
			...options,
		});
		const issue = async (name: string) => (await credentials.issue(DEFAULT_PROJECT, name)).token;
		const unregister = registerCredentialIssuer(gateway.url, issue);
		cleanups.push(async () => {
			unregister();
			await gateway.close();
		});
		return { gateway, destroyed, issue };
	}

	/** 经过会让连接静默的代理连接到网关的假 Agent。 */
	async function connectThroughProxy(
		gateway: AgentGatewayServer,
		issue: (name: string) => Promise<string>,
		name: string,
	): Promise<{ agent: FakeAgent; proxy: SilentProxy }> {
		const proxy = await startSilentProxy(gateway.url);
		const unregister = registerCredentialIssuer(proxy.url, issue);
		cleanups.push(async () => {
			unregister();
			await proxy.close();
		});
		const agent = await FakeAgent.connect(proxy.url, { name }, { clock, preparing: true });
		cleanups.push(() => agent.disconnect());
		return { agent, proxy };
	}

	/** 连上网关、一直没发握手消息的 h2c 连接。`closed` 在连接关闭时兑现。 */
	function openedWithoutHandshake(url: string) {
		const session = connectHttp2(new URL(url));
		session.on("error", () => {});
		const closed = new Promise<void>((resolve) => session.on("close", () => resolve()));
		cleanups.push(() => {
			session.destroy();
		});
		return { session, closed };
	}

	it("连接静默中断：控制面发现，这台 Agent 下线，别的连接不受影响", async () => {
		const { clock: probeClock } = countingClock(INTERVAL_MS);
		const { gateway, destroyed, issue } = await startGateway({
			keepalive: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS, clock: probeClock },
		});
		const direct = await FakeAgent.connect(
			gateway.url,
			{ name: "healthy-direct" },
			{ clock, preparing: true },
		);
		cleanups.push(() => direct.disconnect());
		const { proxy } = await connectThroughProxy(gateway, issue, "goes-silent");
		expect(await statusOf("goes-silent")).toBe("online");

		proxy.goSilent();

		await eventually(async () => expect(await statusOf("goes-silent")).toBe("offline"), 8000);
		expect(hub.connection(ref("goes-silent"))).toBeUndefined();
		expect(destroyed).toHaveLength(1);
		// 应答照常的那条连接没有被动。
		expect(await statusOf("healthy-direct")).toBe("online");
		expect(hub.connection(ref("healthy-direct"))?.closed).toBe(false);
	});

	it("连接应答探测但很久没有任何消息：一直在线", async () => {
		const { clock: probeClock, counter } = countingClock(INTERVAL_MS);
		const { gateway, destroyed } = await startGateway({
			keepalive: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS, clock: probeClock },
		});
		const agent = await FakeAgent.connect(
			gateway.url,
			{ name: "quiet-but-alive" },
			{ clock, preparing: true },
		);
		cleanups.push(() => agent.disconnect());

		// 探测来回了多次。
		await eventually(() => expect(counter.rounds).toBeGreaterThanOrEqual(8), 8000);

		expect(destroyed).toEqual([]);
		expect(await statusOf("quiet-but-alive")).toBe("online");
		expect(hub.connection(ref("quiet-but-alive"))?.closed).toBe(false);
		// 同一条流还能用：控制面推的消息到得了。
		const before = agent.received.length;
		hub
			.connection(ref("quiet-but-alive"))
			?.outbox.push(create(ServerMessageSchema, { body: { case: "welcome", value: {} } }));
		await eventually(() => expect(agent.received.length).toBeGreaterThan(before));
	});

	it("没握手的连接：应答探测就不被保活关掉（握手时限另算），不应答就被关掉", async () => {
		const handshakeTimers = manualHandshakeTimers();
		const { clock: probeClock, counter } = countingClock(INTERVAL_MS);
		const { gateway, destroyed } = await startGateway({
			keepalive: { intervalMs: INTERVAL_MS, timeoutMs: TIMEOUT_MS, clock: probeClock },
			handshakeTimers,
		});
		const responsive = openedWithoutHandshake(gateway.url);
		await eventually(() => expect(counter.rounds).toBeGreaterThanOrEqual(6), 8000);
		expect(destroyed).toEqual([]);
		expect(responsive.session.closed).toBe(false);
		// 它要关，只能靠握手时限。
		handshakeTimers.fireAll();
		await responsive.closed;
		expect(destroyed).toEqual([]);

		// 另一条没握手、也不应答的连接：握手时限没有触发，保活把它关掉。
		const proxy = await startSilentProxy(gateway.url);
		cleanups.push(() => proxy.close());
		const silent = openedWithoutHandshake(proxy.url);
		// 网关那边已经有了这条连接（握手计时器设下了），再让它静默。
		await eventually(() => expect(handshakeTimers.pending).toBe(1));
		proxy.goSilent();
		await silent.closed;
		expect(destroyed).toHaveLength(1);
	});

	it("同名的新连接登记之后，旧连接迟到的超时只关旧连接", async () => {
		const probeClock = new ManualKeepaliveClock();
		const rounds = { acked: 0 };
		const watched: KeepaliveClock = {
			now: () => probeClock.now(),
			set: (callback, ms) => {
				if (ms === 1000) rounds.acked++;
				return probeClock.set(callback, ms);
			},
			clear: (handle) => probeClock.clear(handle),
		};
		const { gateway, destroyed, issue } = await startGateway({
			keepalive: {
				intervalMs: 1000,
				timeoutMs: 1500,
				clock: watched,
				timing: new ScriptedTiming(),
			},
		});
		const { proxy } = await connectThroughProxy(gateway, issue, "replaced");
		const oldConnection = hub.connection(ref("replaced"));
		// 旧流的收尾（关连接、解除登记）从 detach 进来：记下旧连接的这一次，用来等它收完。
		const oldDetached: Promise<void>[] = [];
		const detach = hub.detach.bind(hub);
		const detachSpy = vi.spyOn(hub, "detach").mockImplementation((conn) => {
			const done = detach(conn);
			if (conn === oldConnection) oldDetached.push(done);
			return done;
		});
		cleanups.push(() => detachSpy.mockRestore());
		proxy.goSilent();
		// 新连接顶掉旧连接：它们各有一个探测循环。
		const fresh = await FakeAgent.connect(
			gateway.url,
			{ name: "replaced" },
			{ clock, preparing: true },
		);
		cleanups.push(() => fresh.disconnect());
		const newConnection = hub.connection(ref("replaced"));
		expect(newConnection).not.toBe(oldConnection);
		// 新连接准备好环境（和引擎收到第一次心跳时一样），派发的闸门放行它。
		expect(newConnection?.heartbeat()).toBe(true);
		expect(connectionBlock(newConnection, false)).toBeNull();
		const setsBefore = rounds.acked;

		// 两边都发出探测；新连接的应答真的回来，旧连接的不会。
		probeClock.advance(1000);
		await eventually(() => expect(rounds.acked).toBeGreaterThan(setsBefore));
		// 旧连接的超时到了：只关它自己的会话。
		probeClock.advance(1500);

		await eventually(() => expect(destroyed).toHaveLength(1));
		// 等旧流收完。
		await eventually(() => expect(oldDetached).toHaveLength(1));
		await oldDetached[0];
		// 旧流收尾之后，同一条新连接仍然准备好、闸门放行，控制面推的消息也到得了。
		expect(hub.connection(ref("replaced"))).toBe(newConnection);
		expect(newConnection?.ready).toBe(true);
		expect(connectionBlock(hub.connection(ref("replaced")), false)).toBeNull();
		const before = fresh.received.length;
		expect(
			newConnection?.send(create(ServerMessageSchema, { body: { case: "welcome", value: {} } })),
		).toBe("sent");
		await eventually(() => expect(fresh.received.length).toBeGreaterThan(before));
		expect(newConnection?.closed).toBe(false);
		expect(await statusOf("replaced")).toBe("online");
	});

	it("探测期间的长时间无响应不算探测失败：健康的连接不被关", async () => {
		const probeClock = new ManualKeepaliveClock();
		const marks = { rounds: 0 };
		const watched: KeepaliveClock = {
			now: () => probeClock.now(),
			set: (callback, ms) => {
				if (ms === 1000) marks.rounds++;
				return probeClock.set(callback, ms);
			},
			clear: (handle) => probeClock.clear(handle),
		};
		// 探测发出之后很久才被处理。
		const { gateway, destroyed } = await startGateway({
			keepalive: {
				intervalMs: 1000,
				timeoutMs: 1500,
				clock: watched,
				timing: new ScriptedTiming([[1000, 7000]]),
			},
		});
		const agent = await FakeAgent.connect(
			gateway.url,
			{ name: "late-probe-but-healthy" },
			{ clock, preparing: true },
		);
		cleanups.push(() => agent.disconnect());
		const before = marks.rounds;

		probeClock.advance(1000);
		// 同步地把时间拨过去：应答还在 socket 里，没来得及读。
		probeClock.jumpTo(7000);
		expect(destroyed).toEqual([]);
		// 应答之后接着下一轮。
		await eventually(() => expect(marks.rounds).toBeGreaterThan(before));

		expect(destroyed).toEqual([]);
		expect(await statusOf("late-probe-but-healthy")).toBe("online");
		expect(hub.connection(ref("late-probe-but-healthy"))?.closed).toBe(false);
	});

	it("观测随网关启动而开始、随关闭而停；监听失败不留下定时器", async () => {
		const probeClock = new ManualKeepaliveClock();
		const { gateway } = await startGateway({ keepalive: { clock: probeClock } });
		// 观测的定时器。
		expect(probeClock.pending).toBe(1);
		const session = openedWithoutHandshake(gateway.url);
		await eventually(() => expect(probeClock.pending).toBe(2));
		await gateway.close();
		await session.closed;
		await eventually(() => expect(probeClock.pending).toBe(0));

		// 端口被占着：监听失败，观测没有开始。
		const occupied = createServer();
		await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
		const address = occupied.address();
		const port = typeof address === "object" && address !== null ? address.port : 0;
		const failedClock = new ManualKeepaliveClock();
		await expect(
			startAgentGateway({
				host: "127.0.0.1",
				port,
				hub,
				authenticator,
				keepalive: { clock: failedClock },
			}),
		).rejects.toBeDefined();
		expect(failedClock.pending).toBe(0);
	});
});

/** 手动触发的握手计时器：不到时间不触发，`fireAll` 触发所有还没清掉的。 */
function manualHandshakeTimers(): HandshakeTimers & { pending: number; fireAll(): void } {
	const entries: Array<{ callback: () => void; cleared: boolean }> = [];
	return {
		set(callback) {
			const entry = { callback, cleared: false };
			entries.push(entry);
			return entry;
		},
		clear(handle) {
			(handle as { cleared: boolean }).cleared = true;
		},
		get pending() {
			return entries.filter((entry) => !entry.cleared).length;
		},
		fireAll() {
			for (const entry of entries) {
				if (entry.cleared) continue;
				entry.cleared = true;
				entry.callback();
			}
		},
	};
}
