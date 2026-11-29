// 能力端口的票据（#504）：签名钥匙的生成、加密保存、签发、轮换；签发和轮换的管理命令；Welcome 和 PeerKeys 里的公钥。
import { createPrivateKey, randomBytes } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PEER_TICKET_LOG, runPeerTicketCommand } from "../src/agents/peer-ticket-cli.js";
import {
	PEER_TICKET_TYPE,
	PeerTicketKeyError,
	PeerTickets,
	PUBLISH_LEAD_MS,
	rotatePeerKey,
	sessionTicket,
	signTicket,
	TASK_TICKET_GRACE_MS,
	TICKET_MAX_MS,
} from "../src/agents/peer-tickets.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { agents, peerTicketKeys } from "../src/db/schema.js";
import { vaultKey } from "../src/db/vault-schema.js";
import { openVaultKey } from "../src/secrets/vault-key.js";
import { FakeAgent } from "./support/fake-agent.js";
import { ManualClock } from "./support/manual-clock.js";
import { decodePeerTicket } from "./support/peer-ticket.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const T0 = new Date("2026-11-29T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

describe("签名钥匙和票据", () => {
	let testDb: TestDatabase;
	let database: Database;
	const vault = randomBytes(32);

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});
	beforeEach(async () => {
		await database.db.delete(peerTicketKeys);
	});

	it("第一次打开生成一把钥匙；任务票据是用公布的公钥验得过的 JWT，内容写明谁在哪个项目里调用哪台、到什么时候", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		const keys = tickets.published(T0);
		expect(keys).toHaveLength(1);
		expect(keys[0]?.publicKey).toHaveLength(32);
		const ticket = tickets.forTask(
			{ id: "task-1", attempt: 2, timeoutSeconds: 600 },
			"proj",
			"agent-a",
			"agent-b",
			T0,
		);
		const decoded = decodePeerTicket(ticket, keys);
		expect(decoded.valid).toBe(true);
		expect(decoded.header).toEqual({ alg: "EdDSA", typ: PEER_TICKET_TYPE, kid: keys[0]?.kid });
		expect(decoded.payload).toEqual({
			iss: "sfly",
			aud: "agent-b",
			sub: "agent:agent-a",
			prj: "proj",
			tsk: "task-1",
			att: 2,
			iat: seconds(T0),
			exp: seconds(at(600_000 + TASK_TICKET_GRACE_MS)),
		});
		// 改了内容（换一台目标）签名就对不上。
		const [h, , s] = ticket.split(".");
		const forged = Buffer.from(JSON.stringify({ ...decoded.payload, aud: "agent-c" })).toString(
			"base64url",
		);
		expect(decodePeerTicket(`${h}.${forged}.${s}`, keys).valid).toBe(false);
		// 再打开（控制面重启）用同一把，不另生成。
		const again = await PeerTickets.open(database.db, vault, at(1000));
		expect(again.published(at(1000)).map((k) => k.kid)).toEqual([keys[0]?.kid]);
	});

	it("和 Agent 共用的样例（testdata/peer-ticket-case.json）：同一把钥匙签出同一张票据（Agent 那边的测试验它）", async () => {
		const sample = JSON.parse(
			await readFile(new URL("../../../testdata/peer-ticket-case.json", import.meta.url), "utf8"),
		) as Record<string, string | number>;
		const seed = Buffer.from(String(sample.seed_hex), "hex");
		const key = createPrivateKey({
			key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
			format: "der",
			type: "pkcs8",
		});
		const now = new Date(Number(sample.now_ms));
		const ticket = signTicket(
			key,
			String(sample.kid),
			{
				project: String(sample.project),
				audience: String(sample.audience),
				subject: "agent:runner",
				task: { id: "t-1", attempt: 3 },
				expiresAt: new Date(now.getTime() + 600_000),
			},
			now,
		);
		expect(ticket).toBe(sample.ticket);
	});

	it("任务的超时再长，票据最多 7 天", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		const ticket = tickets.forTask(
			{ id: "t", attempt: 1, timeoutSeconds: 4_294_967_295 },
			"proj",
			"a",
			"b",
			T0,
		);
		expect(decodePeerTicket(ticket, tickets.published(T0)).payload.exp).toBe(
			seconds(at(TICKET_MAX_MS)),
		);
	});

	it("会话的票据：签给工作台和会话，不带任务，有效期是给的长度", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		const ticket = sessionTicket(
			tickets,
			{ id: "s-1", projectId: "proj" },
			"workbench",
			30 * 60_000,
			T0,
		);
		expect(decodePeerTicket(ticket, tickets.published(T0))).toMatchObject({
			valid: true,
			payload: {
				aud: "workbench",
				sub: "session:s-1",
				prj: "proj",
				exp: seconds(at(30 * 60_000)),
			},
		});
		expect(decodePeerTicket(ticket, tickets.published(T0)).payload).not.toHaveProperty("tsk");
	});

	it("私钥用保险库钥匙加密存在库里：换一把保险库钥匙签不出票据，库里没有私钥的原文", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		tickets.sign({ project: "p", audience: "a", subject: "agent:b", expiresAt: at(60_000) }, T0);
		const other = await PeerTickets.open(database.db, randomBytes(32), T0);
		expect(() =>
			other.sign({ project: "p", audience: "a", subject: "agent:b", expiresAt: at(60_000) }, T0),
		).toThrow(PeerTicketKeyError);
		const [row] = await database.db.select().from(peerTicketKeys);
		// PKCS#8 的 Ed25519 私钥以这 16 个字节开头：加密之后不该出现。
		expect(
			row?.sealedPrivateKey.includes(Buffer.from("302e020100300506032b657004220420", "hex")),
		).toBe(false);
	});

	it("轮换：新公钥先公布、过一会儿才用来签；旧钥匙签过的票据到期之前一直公布", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		const old = tickets.published(T0)[0]?.kid;
		const rotated = await rotatePeerKey(database.db, vault, at(1000), false);
		expect(rotated.activatesAt).toEqual(at(1000 + PUBLISH_LEAD_MS));
		expect(rotated.retiresAt).toEqual(at(1000 + PUBLISH_LEAD_MS + TICKET_MAX_MS));

		expect(await tickets.refresh(at(2000), T0)).toBe(true);
		expect(tickets.published(at(2000)).map((k) => k.kid)).toEqual([old, rotated.kid]);
		const kidOf = (now: Date) =>
			decodePeerTicket(
				tickets.sign({ project: "p", audience: "a", subject: "agent:b", expiresAt: now }, now),
				tickets.published(now),
			).header.kid;
		expect(kidOf(at(2000))).toBe(old);
		const active = at(1000 + PUBLISH_LEAD_MS);
		expect(await tickets.refresh(active, at(2000))).toBe(false);
		expect(kidOf(active)).toBe(rotated.kid);
		// 到了旧钥匙的停用时间：公布的只剩新的，这算变了（要推 PeerKeys）。
		const retired = at(1001 + PUBLISH_LEAD_MS + TICKET_MAX_MS);
		expect(await tickets.refresh(retired, active)).toBe(true);
		expect(tickets.published(retired).map((k) => k.kid)).toEqual([rotated.kid]);
	});

	it("轮换时让旧钥匙立即失效（泄露了）：新钥匙马上启用，旧公钥马上不再公布", async () => {
		const tickets = await PeerTickets.open(database.db, vault, T0);
		const rotated = await rotatePeerKey(database.db, vault, at(1000), true);
		expect(await tickets.refresh(at(1000), T0)).toBe(true);
		expect(tickets.published(at(1000)).map((k) => k.kid)).toEqual([rotated.kid]);
		const ticket = tickets.sign(
			{ project: "p", audience: "a", subject: "agent:b", expiresAt: at(60_000) },
			at(1000),
		);
		expect(decodePeerTicket(ticket, tickets.published(at(1000))).header.kid).toBe(rotated.kid);
	});
});

describe("管理命令：peer-ticket、rotate-peer-key", () => {
	let testDb: TestDatabase;
	let database: Database;
	let dataDir: string;

	beforeEach(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		dataDir = await makeTempDir("sfly-peer-ticket-");
	});
	afterEach(async () => {
		await database.close();
		await testDb.drop();
		await rm(dataDir, { recursive: true, force: true });
	});

	/** 控制面启动过一次：有了保险库钥匙和签名钥匙；登记一台 Agent。 */
	const started = async () => {
		const key = await openVaultKey(dataDir, database.db);
		await PeerTickets.open(database.db, key, T0);
		await database.db.insert(agents).values({
			name: "workbench",
			projectId: "default" as never,
			info: {} as never,
			status: "offline",
			registeredAt: T0,
			lastSeenAt: T0,
		});
		return key;
	};
	const run = async (command: "peer-ticket" | "rotate-peer-key", argv: string[]) => {
		const out: string[] = [];
		const err: string[] = [];
		const sink = (lines: string[]) =>
			new Writable({
				write(chunk, _encoding, done) {
					lines.push(String(chunk));
					done();
				},
			});
		const code = await runPeerTicketCommand(command, argv, {
			databaseUrl: testDb.url,
			dataDir,
			stdout: sink(out),
			stderr: sink(err),
			operator: "ops",
			now: () => T0,
		});
		return { code, out: out.join(""), err: err.join("") };
	};
	const published = async (key: Buffer) =>
		(await PeerTickets.open(database.db, key, T0)).published(T0);

	it("给登记过的 Agent 签一张 10 分钟的票据，印在标准输出；签发记一行日志（谁、给哪台、到期时间），日志只有属主可读", async () => {
		const key = await started();
		const result = await run("peer-ticket", ["default", "workbench"]);
		expect(result.code).toBe(0);
		const ticket = decodePeerTicket(result.out.trim(), await published(key));
		expect(ticket.valid).toBe(true);
		expect(ticket.payload).toMatchObject({
			aud: "workbench",
			prj: "default",
			sub: "admin:ops",
			exp: seconds(at(10 * 60_000)),
		});
		const log = join(dataDir, PEER_TICKET_LOG);
		expect(JSON.parse(await readFile(log, "utf8"))).toEqual({
			at: T0.toISOString(),
			operator: "ops",
			project: "default",
			agent: "workbench",
			expires_at: at(10 * 60_000).toISOString(),
		});
		expect((await stat(log)).mode & 0o777).toBe(0o600);
		expect(result.err).toContain("已给项目 default 的 Agent workbench 签了一张票据");
		expect(result.err).not.toContain(result.out.trim());
	});

	it("--minutes 给期限，最长 60 分钟；用法不对退出码 2", async () => {
		await started();
		const thirty = await run("peer-ticket", ["default", "workbench", "--minutes", "30"]);
		expect(thirty.code).toBe(0);
		expect(decodePeerTicket(thirty.out.trim(), []).payload.exp).toBe(seconds(at(30 * 60_000)));
		for (const argv of [
			["default", "workbench", "--minutes", "61"],
			["default", "workbench", "--minutes", "0"],
			["default"],
			["default", "workbench", "--all"],
		]) {
			expect((await run("peer-ticket", argv)).code, argv.join(" ")).toBe(2);
		}
	});

	it("项目里没有这台 Agent：不签，也不记日志", async () => {
		await started();
		for (const argv of [
			["default", "ghost"],
			["other", "workbench"],
		]) {
			const result = await run("peer-ticket", argv);
			expect(result.code).toBe(1);
			expect(result.out).toBe("");
		}
		await expect(stat(join(dataDir, PEER_TICKET_LOG))).rejects.toThrow(
			expect.objectContaining({ code: "ENOENT" }),
		);
	});

	it("控制面还没在这个库上启动过：不生成钥匙，写明先启动控制面", async () => {
		const result = await run("peer-ticket", ["default", "workbench"]);
		expect(result.code).toBe(1);
		expect(result.err).toContain("先启动一次控制面");
		expect(await database.db.select().from(vaultKey)).toEqual([]);
	});

	it("rotate-peer-key：库里多一把 2 分钟后启用的钥匙", async () => {
		await started();
		const result = await run("rotate-peer-key", []);
		expect(result.code).toBe(0);
		const keys = await database.db.select().from(peerTicketKeys);
		expect(keys).toHaveLength(2);
		expect(keys.map((k) => k.activatesAt).sort((a, b) => a.getTime() - b.getTime())).toEqual([
			T0,
			at(PUBLISH_LEAD_MS),
		]);
		expect((await run("rotate-peer-key", ["--all"])).code).toBe(2);
	});
});

describe("Welcome 和 PeerKeys", () => {
	let cp: TestControlPlane;
	const clock = new ManualClock(T0);

	beforeAll(async () => {
		cp = await startTestControlPlane({ clock, peerKeySweepIntervalMs: 50 });
	});
	afterAll(async () => {
		await cp.close();
	});

	it("Welcome 带 Agent 的项目、公布的公钥和控制面的时间；轮换之后在线的 Agent 收到新的公钥列表", async () => {
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		expect(agent.welcome.project).toBe("default");
		expect(agent.welcome.peerKeys).toHaveLength(1);
		expect(agent.welcome.serverTimeMs).toBe(BigInt(T0.getTime()));
		const rotated = await runPeerTicketCommand("rotate-peer-key", [], {
			databaseUrl: cp.database.url,
			dataDir: cp.dataDir,
			stdout: new Writable({ write: (_c, _e, done) => done() }),
			stderr: new Writable({ write: (_c, _e, done) => done() }),
			now: () => clock.now(),
		});
		expect(rotated).toBe(0);
		const message = await agent.next("peerKeys");
		expect(message.body.case === "peerKeys" && message.body.value.keys.map((k) => k.kid)).toEqual([
			agent.welcome.peerKeys[0]?.kid,
			expect.any(String),
		]);
		await agent.close();
	});
});
