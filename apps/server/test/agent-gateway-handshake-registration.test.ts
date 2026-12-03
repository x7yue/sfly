// 握手失效（流取消、握手超时）和登记的互斥，用真实的 AgentHub 和数据库（#724 第 2 轮审查）：
// 同名的旧连接在线，新握手在认证之后、登记之前（或登记期间）被取消或超时，**旧连接必须仍然在线、还能收消息**——
// 真实的 attach 会写在线状态、替换连接表、关闭旧连接，事后再 detach 新连接恢复不了已经被关掉的旧连接。
import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AgentCredentialService } from "../src/agents/agent-credentials.js";
import { AgentHub, HandshakeNoLongerValid } from "../src/agents/agent-hub.js";
import { openDatabase } from "../src/db/database.js";
import {
	type AgentGatewayServer,
	type HandshakeTimers,
	startAgentGateway,
} from "../src/gateway/agent-gateway.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { AsyncQueue } from "../src/util/async-queue.js";
import { Mutex } from "../src/util/mutex.js";
import { eventually } from "./support/eventually.js";
import { agentClock, FakeAgent, registerCredentialIssuer } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const NAME = "same-name";
const ref = { project: DEFAULT_PROJECT, name: NAME };
const START = "2025-03-07T00:00:00.000Z";

describe("握手在登记前失效：同名的旧连接不能被动", () => {
	const clock = new ManualClock(START);
	let testDb: TestDatabase;
	let database: ReturnType<typeof openDatabase>;
	let hub: AgentHub;
	let gateway: AgentGatewayServer;
	let unregister: () => void = () => {};
	const timers: Array<{ callback: () => void; cleared: boolean }> = [];
	const handshakeTimers: HandshakeTimers = {
		set: (callback) => {
			const entry = { callback, cleared: false };
			timers.push(entry);
			return entry;
		},
		clear: (handle) => {
			(handle as { cleared: boolean }).cleared = true;
		},
	};
	// 登记里的「再看一遍资格」（recheck）：测试里可以扣住它，让握手失效发生在认证之后、写库之前。
	let lastToken = "";
	let holdRecheck: Promise<void> | undefined;
	let recheckWaiting = 0;
	const agents: FakeAgent[] = [];

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({ db: database.db, clock, mutex: new Mutex(), version: "1.0.0" });
		const real = new AgentAuthenticator({ db: database.db, clock });
		const authenticator = {
			authenticate: (token: string, name: string) => real.authenticate(token, name),
			recheck: async (...args: Parameters<AgentAuthenticator["recheck"]>) => {
				if (holdRecheck) {
					recheckWaiting += 1;
					await holdRecheck;
				}
				return real.recheck(...args);
			},
		} as unknown as AgentAuthenticator;
		gateway = await startAgentGateway({
			host: "127.0.0.1",
			port: 0,
			hub,
			authenticator,
			handshakeTimers,
		});
		const credentials = new AgentCredentialService({ db: database.db, clock });
		unregister = registerCredentialIssuer(
			gateway.url,
			async (name) => (await credentials.issue(DEFAULT_PROJECT, name)).token,
		);
		// 取 NAME 的凭据，给新握手的 Hello 用。
		lastToken = (await credentials.issue(DEFAULT_PROJECT, NAME)).token;
	});
	afterEach(async () => {
		holdRecheck = undefined;
		recheckWaiting = 0;
		await Promise.all(agents.splice(0).map((agent) => agent.disconnect()));
		timers.length = 0;
	});
	afterAll(async () => {
		unregister();
		await gateway.close();
		await database.close();
		await testDb.drop();
	});

	/** 旧连接在线：返回控制面里它的连接对象。 */
	async function oldOnline() {
		const agent = await FakeAgent.connect(gateway.url, { name: NAME }, { preparing: true });
		agents.push(agent);
		const conn = hub.connection(ref);
		if (!conn) throw new Error("旧连接没有登记");
		return { agent, conn };
	}

	/** 同名的新握手：认证通过之后卡在登记里（recheck 被扣住）；返回假 Agent（可以取消）和握手结果。 */
	async function newHandshakeHeldInRegistration() {
		let handle: FakeAgent | undefined;
		let release: () => void = () => {};
		holdRecheck = new Promise<void>((resolve) => {
			release = resolve;
		});
		const handshake = FakeAgent.connectRaw(
			gateway.url,
			(agent) => {
				handle = agent;
				agent.send({
					case: "hello",
					value: {
						name: NAME,
						// 用同一个名字的凭据：FakeAgent.connect 签发并缓存了，这里重新取一次（同一个控制面同一个名字复用）。
						token: lastToken,
						slots: 1,
						agentVersion: "1.0.0",
						...agentClock(Date.parse(START), 7_000),
					},
				});
			},
			{ name: NAME, timeoutMs: 3_000 },
		);
		handshake.catch(() => {});
		await eventually(() => expect(recheckWaiting).toBeGreaterThan(0));
		return { handle: handle as FakeAgent, handshake, release };
	}

	/**
	 * 控制面里登记（attach）和回收（detach）都在 hub 的互斥锁里：往锁里排两次空操作，等它们跑完就是前面在途的登记和回收都做完了
	 * （不靠真实的等待）。
	 */
	const registrationSettled = async (conn: NonNullable<ReturnType<typeof hub.connection>>) => {
		for (let i = 0; i < 3; i++) {
			await hub.recordClock(conn, { agentTimeMs: Date.parse(START), monotonicMs: 1 }, clock.now());
			await new Promise((resolve) => setImmediate(resolve));
		}
	};

	const oldStillServing = async (agent: FakeAgent, conn: ReturnType<typeof hub.connection>) => {
		if (conn) await registrationSettled(conn);
		// 控制面里还是同一个旧连接、没有被关；它还能收控制面推的消息（派任务走的就是这条出站队列）。
		expect(hub.connection(ref)).toBe(conn);
		expect(conn?.closed).toBe(false);
		expect(agent.ended).toBe(false);
		const before = agent.received.length;
		conn?.outbox.push(create(ServerMessageSchema, { body: { case: "welcome", value: {} } }));
		await eventually(() => expect(agent.received.length).toBeGreaterThan(before));
	};

	it("握手超时发生在认证之后、登记期间：旧连接仍然在线、还能收消息（不被替换、不被关闭）", async () => {
		const { agent, conn } = await oldOnline();
		const { release, handshake } = await newHandshakeHeldInRegistration();
		// 新握手的计时器是最后登记的那个：时限到了，连接被关。
		timers.at(-1)?.callback();
		release();
		await expect(handshake).rejects.toBeDefined();
		await oldStillServing(agent, conn);
	});

	it("流在认证之后、登记之前被取消：旧连接仍然在线、还能收消息", async () => {
		const { agent, conn } = await oldOnline();
		const { handle, release, handshake } = await newHandshakeHeldInRegistration();
		await handle.disconnect();
		release();
		await expect(handshake).rejects.toBeDefined();
		await oldStillServing(agent, conn);
	});

	it("没有失效的新握手照常顶掉旧连接（互斥只管失效的）", async () => {
		const { conn } = await oldOnline();
		const fresh = await FakeAgent.connect(gateway.url, { name: NAME }, { preparing: true });
		agents.push(fresh);
		await eventually(() => expect(conn.closed).toBe(true));
		expect(hub.connection(ref)).not.toBe(conn);
	});
});

describe("AgentHub.attach 的 stillValid：写库期间失效也不发布、不顶旧连接", () => {
	const clock = new ManualClock(START);
	let testDb: TestDatabase;
	let database: ReturnType<typeof openDatabase>;
	let hub: AgentHub;
	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		hub = new AgentHub({ db: database.db, clock, mutex: new Mutex(), version: "1.0.0" });
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	const info = {
		agent_version: "1.0.0",
		os: "linux",
		arch: "x86_64",
		slots: 1,
		installed_packages: [],
		dev_packages: [],
		capabilities: [],
		source_address: "127.0.0.1",
	};
	const clockReading = { agentTimeMs: Date.parse(START), monotonicMs: 1_000 };
	const attach = (name: string, stillValid?: () => boolean) =>
		hub.attach(
			DEFAULT_PROJECT,
			name,
			info,
			new AsyncQueue(),
			clockReading,
			clock.now(),
			{ kind: "none" },
			undefined,
			stillValid,
		);
	/** 登记一个已经在线（推过 Welcome）的连接。 */
	const online = async (name: string) => {
		const conn = await attach(name);
		conn.welcome(
			create(ServerMessageSchema, { body: { case: "welcome", value: {} } }),
			clock.now(),
		);
		return conn;
	};
	const statusOf = async (name: string) =>
		(await database.db.query.agents.findFirst({ where: (a, { eq }) => eq(a.name, name) }))?.status;

	it("写库之后、发布之前失效：旧连接还在线（库里仍是在线）、没发布新连接", async () => {
		const old = await online("late-old");
		let calls = 0;
		// 第一次（写库之前）有效，第二次（写库之后、发布之前）失效。
		await expect(attach("late-old", () => ++calls === 1)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(hub.connection({ project: DEFAULT_PROJECT, name: "late-old" })).toBe(old);
		expect(old.closed).toBe(false);
		expect(await statusOf("late-old")).toBe("online");
	});

	it("写库之后失效、从没登记过：库里没有这一行（不留下在线或离线的假记录），没有发布连接", async () => {
		let calls = 0;
		await expect(attach("late-new", () => ++calls === 1)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(hub.connection({ project: DEFAULT_PROJECT, name: "late-new" })).toBeUndefined();
		expect(await rowOf("late-new")).toBeUndefined();
	});

	// 被拒的登记不能留下它自己的资料：用和旧记录不同的版本信息、认证方式、时钟读数，比对拒绝前后的库行和管理视图。
	const infoB = {
		...info,
		agent_version: "9.9.9",
		os: "darwin",
		arch: "aarch64",
		slots: 7,
		capabilities: [{ name: "gpu", version: 1 }],
		source_address: "10.9.9.9",
	};
	const clockB = { agentTimeMs: Date.parse(START) + 5_000, monotonicMs: 2_000 };
	const attachWith = (name: string, stillValid: () => boolean) =>
		hub.attach(
			DEFAULT_PROJECT,
			name,
			infoB,
			new AsyncQueue(),
			clockB,
			new Date(clock.now().getTime() + 1_000),
			{ kind: "shared" },
			undefined,
			stillValid,
		);
	const rowOf = (name: string) =>
		database.db.query.agents.findFirst({ where: (a, { eq }) => eq(a.name, name) });
	const viewOf = async (name: string) => JSON.stringify(await hub.find(DEFAULT_PROJECT, name));

	it("写库之后失效、旧连接还活着：库行和管理视图和拒绝之前逐项一样（版本、端点、能力、认证方式、时钟都是旧的）", async () => {
		const old = await online("keep-old");
		const beforeRow = JSON.stringify(await rowOf("keep-old"));
		const beforeView = await viewOf("keep-old");
		let calls = 0;
		await expect(attachWith("keep-old", () => ++calls === 1)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(JSON.stringify(await rowOf("keep-old"))).toBe(beforeRow);
		expect(await viewOf("keep-old")).toBe(beforeView);
		expect(hub.connection({ project: DEFAULT_PROJECT, name: "keep-old" })).toBe(old);
		expect(old.closed).toBe(false);
	});

	it("写库之后失效、没有活着的旧连接（库里是上次断开后的离线记录）：库行原样，不变成在线", async () => {
		const old = await online("keep-offline");
		await hub.detach(old);
		const beforeRow = JSON.stringify(await rowOf("keep-offline"));
		const beforeView = await viewOf("keep-offline");
		let calls = 0;
		await expect(attachWith("keep-offline", () => ++calls === 1)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(JSON.stringify(await rowOf("keep-offline"))).toBe(beforeRow);
		expect(await viewOf("keep-offline")).toBe(beforeView);
	});

	it("提交的等待期间才失效（事务里的检查已经过了）：补偿把写之前的那一行原样放回去，旧连接不动", async () => {
		const old = await online("commit-old");
		const beforeRow = JSON.stringify(await rowOf("commit-old"));
		const beforeView = await viewOf("commit-old");
		let calls = 0;
		await expect(attachWith("commit-old", () => ++calls <= 2)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(JSON.stringify(await rowOf("commit-old"))).toBe(beforeRow);
		expect(await viewOf("commit-old")).toBe(beforeView);
		expect(hub.connection({ project: DEFAULT_PROJECT, name: "commit-old" })).toBe(old);
		// 从没登记过的名字：补偿删掉这一行。
		calls = 0;
		await expect(attachWith("commit-new", () => ++calls <= 2)).rejects.toBeInstanceOf(
			HandshakeNoLongerValid,
		);
		expect(await rowOf("commit-new")).toBeUndefined();
	});

	it("写库之前就失效：不写库、不动旧连接", async () => {
		const old = await online("early-old");
		await expect(attach("early-old", () => false)).rejects.toBeInstanceOf(HandshakeNoLongerValid);
		expect(hub.connection({ project: DEFAULT_PROJECT, name: "early-old" })).toBe(old);
		expect(old.closed).toBe(false);
	});
});
