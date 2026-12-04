// PiPool（pi-pool.ts）：跨会话的 pi 进程，直接对对象断言（#1072 第 5.4 节）。从 SessionManager 外面守它的是 reclaim.test.ts、
// sessions.test.ts、interrupt.test.ts（上限、最久没用、闲置回收），这里补直接对象的几条。
import type { PromptCommandBody } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import { PiPool } from "../src/pi-pool.js";
import { IDLE_RECLAIM_MS } from "../src/session-options.js";
import { newSession, newTurn, type Session } from "../src/session-state.js";
import { PiFixture } from "./support/pi-fixture.js";

let f: PiFixture;
let sessions: Map<string, Session>;
afterEach(async () => {
	await f?.close();
});

const body: PromptCommandBody = {
	turn: 1,
	message_id: crypto.randomUUID(),
	text: "你好",
	session: { title: "测试", created_by: "tester" },
	workbench: { name: "wb", address: "127.0.0.1:1", workdir: "/unused", ticket: "t" },
	env: {},
	secret_env: {},
};

const setup = (maxProcesses: number) => {
	f = new PiFixture();
	sessions = new Map();
	const pool = new PiPool({ sessions, maxProcesses, clock: f.clock, log: (m) => f.logs.push(m) });
	/** 新会话；`alive`：起一个 pi（`stubborn` 的关了 stdin 也不退出，只有 SIGKILL 结束得了它）。 */
	const add = async (alive: boolean, stubborn = false): Promise<Session> => {
		const session = newSession(crypto.randomUUID(), f.dataDir, f.clock, (owner) => f.pi(owner));
		sessions.set(session.id, session);
		if (alive) {
			const process = session.pi.spawn(f.started);
			if (stubborn) await process.request({ type: "prompt", message: "settle-ignore-term" });
		}
		return session;
	};
	return { pool, add };
};

describe("active：算进上限的进程", () => {
	it("活着的、正在退出的、没有进程但一轮已经开始还没结束的，各算一个", async () => {
		const { pool, add } = setup(8);
		expect(pool.max).toBe(8);
		expect(pool.active).toBe(0);
		await add(true);
		const starting = await add(false);
		starting.turn = newTurn(starting, body, f.clock);
		expect(pool.active).toBe(2);
		const closing = await add(true, true);
		closing.pi.close();
		expect(closing.pi.retiring).toBe(1);
		expect(pool.active).toBe(3);
		starting.turn.ended = true;
		expect(pool.active).toBe(2);
	});
});

describe("admit：上限放得下吗", () => {
	it("没满：放得下，不关任何进程", async () => {
		const { pool, add } = setup(2);
		const first = await add(true);
		expect(pool.admit(await add(false))).toBe(true);
		expect(first.pi.alive).toBe(true);
	});

	it("满了：关最久没用的空闲进程，放得下；一轮在做的不关，都在做就放不下", async () => {
		const { pool, add } = setup(2);
		const older = await add(true, true);
		pool.touch(older);
		f.clock.advance(1000);
		const newer = await add(true);
		pool.touch(newer);
		expect(pool.admit(await add(false))).toBe(true);
		expect([older.pi.alive, older.pi.retiring, newer.pi.alive]).toEqual([false, 1, true]);
		// 现在只有 newer 是活着的；它在做一轮时关不了：放不下。
		newer.turn = newTurn(newer, body, f.clock);
		const third = await add(true);
		third.turn = newTurn(third, body, f.clock);
		expect(pool.active).toBe(3);
		expect(pool.admit(await add(false))).toBe(false);
		expect([newer.pi.alive, third.pi.alive]).toEqual([true, true]);
	});

	it("这个会话自己正在退出的旧进程不重复算：新的要等它退出才起", async () => {
		const { pool, add } = setup(2);
		const own = await add(true, true);
		own.pi.close();
		const other = await add(true);
		expect(pool.active).toBe(2);
		expect(pool.admit(own)).toBe(true);
		expect(other.pi.alive).toBe(true);
	});
});

describe("闲置回收", () => {
	it("arm 之后 IDLE_RECLAIM_MS 没有命令就关掉；touch 过的按剩下的时间再挂；有一轮在做的不关", async () => {
		const { pool, add } = setup(8);
		const idle = await add(true, true);
		pool.touch(idle);
		pool.arm(idle);
		f.clock.advance(IDLE_RECLAIM_MS - 1);
		expect(idle.pi.alive).toBe(true);
		f.clock.advance(1);
		expect([idle.pi.alive, idle.pi.retiring]).toEqual([false, 1]);
		expect(f.logs.filter((m) => m.includes("回收 pi 进程"))).toHaveLength(1);

		const touched = await add(true);
		pool.touch(touched);
		pool.arm(touched);
		f.clock.advance(IDLE_RECLAIM_MS - 10);
		pool.touch(touched);
		f.clock.advance(10);
		expect(touched.pi.alive).toBe(true);
		f.clock.advance(IDLE_RECLAIM_MS - 10);
		expect(touched.pi.alive).toBe(false);

		const busy = await add(true);
		pool.touch(busy);
		pool.arm(busy);
		busy.turn = newTurn(busy, body, f.clock);
		f.clock.advance(IDLE_RECLAIM_MS);
		expect(busy.pi.alive).toBe(true);
	});

	it("disarm 清掉计时；stop 之后清掉全部计时、不再挂新的", async () => {
		const { pool, add } = setup(8);
		const disarmed = await add(true);
		pool.arm(disarmed);
		expect(disarmed.idleTimer).toBeDefined();
		pool.disarm(disarmed);
		expect(disarmed.idleTimer).toBeUndefined();
		const armed = await add(true);
		pool.arm(armed);
		pool.stop();
		expect(armed.idleTimer).toBeUndefined();
		pool.arm(armed);
		expect(armed.idleTimer).toBeUndefined();
		f.clock.advance(IDLE_RECLAIM_MS);
		expect([disarmed.pi.alive, armed.pi.alive]).toEqual([true, true]);
	});

	it("close 清掉计时并关掉进程", async () => {
		const { pool, add } = setup(8);
		const session = await add(true);
		pool.arm(session);
		pool.close(session);
		expect(session.idleTimer).toBeUndefined();
		expect(session.pi.alive).toBe(false);
	});
});
