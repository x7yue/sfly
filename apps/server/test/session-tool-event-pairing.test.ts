// 工具事件的 call_id 经控制面（真数据库、真的 SessionStore）后的配对：事件取自共用夹具
// packages/schema/test/fixtures/tool-event-pairing.json，持久的走落库发布、不持久的走发布，再读事件流和快照。
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type PersistedSessionEvent, SessionEvent } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import type { ProjectId } from "../src/projects/project-id.js";
import { follow } from "../src/sessions/follow.js";
import { SessionStore } from "../src/sessions/session-store.js";
import { TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { ManualClock } from "./support/manual-clock.js";
import { messageId } from "./support/sessions.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

type Fixture = {
	single: Record<string, unknown>[];
	double: { sequential: Record<string, unknown>[]; interleaved: Record<string, unknown>[] };
	partial: Record<string, unknown>[];
};
type Body = Parameters<SessionStore["appendFromAssistant"]>[2];
type Snapshot = Extract<SessionEvent, { type: "snapshot" }>;

/** 读夹具；文件不在时直接抛错。 */
function readFixture(): Fixture {
	const url = new URL(
		"../../../packages/schema/test/fixtures/tool-event-pairing.json",
		import.meta.url,
	);
	return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as Fixture;
}
const fixture = readFixture();

const AT = new Date("2026-01-01T00:00:00.000Z");
const MASK = "******";
const opening = {
	type: "user_message" as const,
	message_id: messageId(1),
	text: "一句话",
	steer: false,
	author: "alice",
	author_user_id: null,
};
/** 夹具里的事件去掉落库后才有的 `seq`、`at`，就是助手服务发来的样子。 */
const bodyOf = (event: Record<string, unknown>): Body => {
	const { seq: _seq, at: _at, ...body } = event;
	return body as Body;
};
const isOutput = (event: Record<string, unknown>) => event.type === "tool_output";

describe("工具事件标识配对（控制面）", () => {
	let testDb: TestDatabase;
	let database: ReturnType<typeof openDatabase>;
	let store: SessionStore;
	let author: string;
	const clock = new ManualClock(AT);

	beforeAll(async () => {
		testDb = await createTestDatabase();
		database = openDatabase(testDb.url, () => {});
		await database.migrate();
		const accounts = new TestAccounts(testDb.url);
		try {
			author = await accounts.user("pairing_author");
		} finally {
			await accounts.close();
		}
		store = new SessionStore({ db: database.db, clock });
	});
	afterAll(async () => {
		await database.close();
		await testDb.drop();
	});

	const running = async () => {
		const project = `p-${randomUUID().slice(0, 8)}` as ProjectId;
		await database.pool.query(
			"insert into projects (id, display_name, created_at) values ($1, $1, now())",
			[project],
		);
		const { id } = await store.create({
			project,
			title: "配对",
			status: "idle",
			createdBy: "alice",
			createdByUserId: author,
		});
		const begun = await store.beginTurn(id, project, opening);
		if (begun.outcome !== "started") throw new Error("没有开始");
		return { id, turn: begun.turn };
	};

	/** 助手服务发来的事件，按夹具里的次序：持久的落库发布，不持久的发布。返回落库的事件。 */
	const play = async (id: string, turn: number, events: Record<string, unknown>[]) => {
		const stored: PersistedSessionEvent[] = [];
		for (const event of events) {
			if (isOutput(event)) {
				await store.publishFromAssistant(id, turn, bodyOf(event));
				continue;
			}
			const result = await store.appendFromAssistant(id, turn, bodyOf(event), AT);
			if (!("stored" in result)) throw new Error(`没有落库：${JSON.stringify(result)}`);
			stored.push(result.stored);
		}
		return stored;
	};

	const open = (sessionId: string, after = 0) => {
		const out: SessionEvent[] = [];
		const stop = store.follow(
			sessionId,
			after,
			{ emit: (event) => out.push(event), drained: () => Promise.resolve() },
			(error) => {
				throw error;
			},
		);
		const snapshots = () => out.filter((event): event is Snapshot => event.type === "snapshot");
		return { out, stop, snapshots };
	};
	const snapshotOf = async (sessionId: string, after = 0): Promise<Snapshot> => {
		const { snapshots, stop } = open(sessionId, after);
		try {
			await eventually(() => expect(snapshots()).toHaveLength(1));
			const snapshot = snapshots()[0] as Snapshot;
			expect(SessionEvent.safeParse(snapshot).success).toBe(true);
			return snapshot;
		} finally {
			stop();
		}
	};
	const callIds = (events: SessionEvent[]) =>
		events.flatMap((event) => ("call_id" in event ? [event.call_id] : []));
	const fromDatabase = async (id: string) => (await store.after(id, 0, 100)) as SessionEvent[];

	it("夹具文件存在、各组事件的数量不变", () => {
		expect(fixture.single).toHaveLength(5);
		expect(fixture.double.sequential).toHaveLength(6);
		expect(fixture.double.interleaved).toHaveLength(6);
		expect(fixture.partial).toHaveLength(6);
	});

	it("标识配对 A：一个调用的实时事件、快照和结果之后的补发", async () => {
		const { id, turn } = await running();
		const live = open(id);
		await eventually(() => expect(live.snapshots()).toHaveLength(1));
		const [call] = await play(id, turn, fixture.single.slice(0, 4));
		await eventually(() =>
			expect(live.out.filter((e) => e.type === "tool_output")).toHaveLength(3),
		);
		const outputs = live.out.filter((e) => e.type === "tool_output");
		expect(callIds(outputs)).toEqual([MASK, MASK, MASK]);

		// 结果之前连上：快照里是这个调用和已经输出的全部文字；带着调用的序号重连也一样。
		const snapshot = await snapshotOf(id);
		expect(snapshot.running_tool).toMatchObject({ call_id: MASK, output: "一\n二\n三\n" });
		expect((await snapshotOf(id, call?.seq ?? 0)).running_tool).toMatchObject({
			call_id: MASK,
			output: "一\n二\n三\n",
		});

		await play(id, turn, fixture.single.slice(4));
		await eventually(() => expect(live.out.at(-1)).toMatchObject({ type: "tool_result" }));
		live.stop();
		// 结果之后：现场清空；从头补发读到的调用和结果的标识都是同一个值、次序不变。
		const replay = open(id);
		await eventually(() => expect(replay.snapshots()).toHaveLength(1));
		replay.stop();
		const types = replay.out.map((event) => event.type);
		expect(types.slice(-3)).toEqual(["tool_call", "tool_result", "snapshot"]);
		expect(callIds(replay.out)).toEqual([MASK, MASK]);
		expect(replay.snapshots()[0]?.running_tool).toBeNull();
	});

	it("标识配对 B：补发期间先到的输出和后到的结果", async () => {
		const { id, turn } = await running();
		await play(id, turn, fixture.single);
		const stored = (await fromDatabase(id)).filter((event) => event.type === "tool_result");
		const result = stored[0] as PersistedSessionEvent;
		// 订阅的一端手动驱动：补发读库期间，同一个调用的输出和结果（已落库）各到一次。
		const listeners = new Set<(event: SessionEvent) => void>();
		const out: SessionEvent[] = [];
		const stop = follow(
			{
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				read: (after, limit) => store.after(id, after, limit),
			},
			0,
			{ emit: (event) => out.push(event), drained: () => Promise.resolve() },
			(error) => {
				throw error;
			},
		);
		for (const listener of listeners) {
			listener({ type: "tool_output", call_id: MASK, text: "晚到的\n" });
			listener(result);
		}
		await eventually(() => expect(out.filter((e) => e.type === "tool_result")).toHaveLength(1));
		await eventually(() => expect(out.length).toBeGreaterThanOrEqual(4));
		stop();
		expect(out.filter((e) => e.type === "tool_output")).toEqual([]);
	});

	it("标识配对 C：两个调用依次执行", async () => {
		const { id, turn } = await running();
		const events = fixture.double.sequential;
		const stored = await play(id, turn, events.slice(0, 4));
		// 第二个调用开始之后的现场。
		expect((await snapshotOf(id)).running_tool).toMatchObject({
			call_id: MASK,
			title: "echo 乙",
			output: "",
		});
		await play(id, turn, events.slice(4));
		expect(callIds(stored)).toEqual([MASK, MASK, MASK]);
		// 库里的调用和结果各自一行。
		const rows = (await fromDatabase(id)).filter(
			(e) => e.type === "tool_call" || e.type === "tool_result",
		);
		expect(rows.map((e) => e.type)).toEqual([
			"tool_call",
			"tool_result",
			"tool_call",
			"tool_result",
		]);
		expect(callIds(rows)).toEqual([MASK, MASK, MASK, MASK]);
		expect((await snapshotOf(id)).running_tool).toBeNull();
	});

	it("标识配对 D：两个调用交错执行", async () => {
		const { id, turn } = await running();
		const events = fixture.double.interleaved;
		await play(id, turn, events.slice(0, 4));
		// 现场里的调用和输出，与夹具里的对照。
		expect((await snapshotOf(id)).running_tool).toMatchObject({
			call_id: MASK,
			title: "echo 乙",
			output: "甲\n乙\n",
		});
		await play(id, turn, events.slice(4, 5));
		expect((await snapshotOf(id)).running_tool).toBeNull();
		await play(id, turn, events.slice(5));
		const rows = (await fromDatabase(id)).filter(
			(e) => e.type === "tool_call" || e.type === "tool_result",
		);
		expect(rows.map((e) => e.type)).toEqual([
			"tool_call",
			"tool_call",
			"tool_result",
			"tool_result",
		]);
		expect(callIds(rows)).toEqual([MASK, MASK, MASK, MASK]);
		expect((await snapshotOf(id)).running_tool).toBeNull();
	});

	it("标识配对 E：两个调用，标识各不相同", async () => {
		const { id, turn } = await running();
		const events = fixture.partial;
		await play(id, turn, events.slice(0, 2));
		expect((await snapshotOf(id)).running_tool).toMatchObject({
			call_id: "c******1",
			output: "甲\n",
		});
		await play(id, turn, events.slice(2, 4));
		expect((await snapshotOf(id)).running_tool).toMatchObject({ call_id: "c******2", output: "" });
		await play(id, turn, events.slice(4));
		const rows = (await fromDatabase(id)).filter(
			(e) => e.type === "tool_call" || e.type === "tool_result",
		);
		expect(callIds(rows)).toEqual(["c******1", "c******1", "c******2", "c******2"]);
		expect((await snapshotOf(id)).running_tool).toBeNull();
	});
});
