// 公布中的签名钥匙的数量有上限（#725）。
import { randomBytes } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import { count } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	PeerKeyLimitError,
	type PeerKeysTruncated,
	PeerTickets,
	rotatePeerKey,
} from "../src/agents/peer-tickets.js";
import { type Database, openDatabase } from "../src/db/database.js";
import { peerTicketKeys } from "../src/db/schema.js";
import { decodePeerTicket } from "./support/peer-ticket.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const T0 = new Date("2026-11-29T00:00:00.000Z");
const MINUTE = 60_000;

describe("公布中的钥匙数量上限", () => {
	let testDb: TestDatabase;
	let database: Database;
	const vault = randomBytes(32);
	const db = () => database.db;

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
		await db().delete(peerTicketKeys);
	});

	/** 库里有 `total` 把公布中的钥匙：第一把是第一次打开生成的，其余逐次轮换出来。 */
	async function publishedKeys(total: number): Promise<PeerTickets> {
		const tickets = await PeerTickets.open(db(), vault, T0);
		for (let i = 1; i < total; i++) await rotatePeerKey(db(), vault, T0, false);
		await tickets.refresh(T0, T0);
		return tickets;
	}

	const rows = async () => {
		const [row] = await db().select({ n: count() }).from(peerTicketKeys);
		return row?.n ?? 0;
	};

	it("已有 63 把时并发轮换：恰一个成功，其余收到 PeerKeyLimitError，最终 64 把", async () => {
		await publishedKeys(63);

		const outcomes = await Promise.allSettled(
			Array.from({ length: 8 }, () => rotatePeerKey(db(), vault, T0, false)),
		);

		expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
		const failed = outcomes.filter((o) => o.status === "rejected");
		expect(failed).toHaveLength(7);
		for (const o of failed) expect(o.reason).toBeInstanceOf(PeerKeyLimitError);
		expect(await rows()).toBe(64);
	});

	it("已有 64 把时普通轮换被拒、库不变；--revoke-old 照常成功，之后只公布 1 把", async () => {
		const tickets = await publishedKeys(64);
		expect(tickets.published(T0)).toHaveLength(64);

		await expect(rotatePeerKey(db(), vault, T0, false)).rejects.toThrow(PeerKeyLimitError);
		expect(await rows()).toBe(64);

		const rotated = await rotatePeerKey(db(), vault, T0, true);
		await tickets.refresh(T0, T0);
		expect(tickets.published(T0).map((k) => k.kid)).toEqual([rotated.kid]);
	});

	it("拒绝的说明写明上限和办法", async () => {
		await publishedKeys(64);
		const error = await rotatePeerKey(db(), vault, T0, false).catch((e: unknown) => e);
		expect((error as Error).message).toContain("64");
		expect((error as Error).message).toContain("--revoke-old");
	});

	it("64 把钥匙的 PeerKeys 消息远小于 4 KiB", async () => {
		const tickets = await publishedKeys(64);
		const bytes = toBinary(
			ServerMessageSchema,
			create(ServerMessageSchema, {
				body: { case: "peerKeys", value: { keys: tickets.published(T0) } },
			}),
		).byteLength;
		expect(bytes).toBe(3459);
		expect(bytes).toBeLessThan(4096);
	});

	describe("库里已有的超量（更旧的版本写进去的）", () => {
		/** 直接写库的钥匙：公钥是随机字节，私钥从不会被解开。 */
		const insertKeys = (specs: { activatesAt: Date }[]) =>
			db()
				.insert(peerTicketKeys)
				.values(
					specs.map((spec) => ({
						kid: randomBytes(12).toString("base64url"),
						publicKey: randomBytes(32),
						sealedPrivateKey: randomBytes(60),
						createdAt: T0,
						activatesAt: spec.activatesAt,
						retiresAt: null,
					})),
				);

		it("钥匙太多时只公布一部分：签名钥匙在里面，按启用时间升序，只报告一次，签出的票据验得过", async () => {
			const events: PeerKeysTruncated[] = [];
			const opened = await PeerTickets.open(db(), vault, T0, (event) => events.push(event));
			await insertKeys([
				...Array.from({ length: 19 }, (_, i) => ({
					activatesAt: new Date(T0.getTime() - (i + 1) * MINUTE),
				})),
				...Array.from({ length: 80 }, (_, i) => ({
					activatesAt: new Date(T0.getTime() + (i + 1) * MINUTE),
				})),
			]);
			await opened.refresh(T0, T0);

			const published = opened.published(T0);
			opened.published(T0);

			expect(published).toHaveLength(64);
			const [signingRow] = await db().select().from(peerTicketKeys);
			const ticket = opened.sign(
				{ project: "p", audience: "a", subject: "s", expiresAt: new Date(T0.getTime() + MINUTE) },
				T0,
			);
			const decoded = decodePeerTicket(ticket, published);
			expect(decoded.valid).toBe(true);
			expect(published.some((k) => k.kid === decoded.header.kid)).toBe(true);
			expect(signingRow).toBeDefined();
			const rowsByKid = new Map(
				(await db().select().from(peerTicketKeys)).map((r) => [r.kid, r.activatesAt.getTime()]),
			);
			const times = published.map((k) => rowsByKid.get(k.kid) ?? Number.NaN);
			expect(times).toEqual([...times].sort((a, b) => a - b));
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({
				stored: 100,
				published: 64,
				signingKid: decoded.header.kid,
			});
		});

		it("没超过 64 把时不截断、不报告", async () => {
			const events: PeerKeysTruncated[] = [];
			const opened = await PeerTickets.open(db(), vault, T0, (event) => events.push(event));
			await insertKeys(
				Array.from({ length: 63 }, (_, i) => ({
					activatesAt: new Date(T0.getTime() + (i + 1) * MINUTE),
				})),
			);
			await opened.refresh(T0, T0);

			expect(opened.published(T0)).toHaveLength(64);
			expect(events).toEqual([]);
		});
	});
});
