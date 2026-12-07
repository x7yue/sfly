// 控制面一侧的连接保活：探测循环的状态机。假时钟、假会话、脚本给定的处理延迟，没有真实的 I/O。
import { describe, expect, it } from "vitest";
import type { TimingSource } from "../src/gateway/probe-timing.js";
import { keepaliveLog, startSessionKeepalive } from "../src/gateway/session-keepalive.js";
import { SourceLogLimit } from "../src/gateway/source-log-limit.js";
import {
	FakeSession,
	ManualKeepaliveClock,
	ScriptedTiming,
} from "./support/manual-keepalive-clock.js";

const INTERVAL = 10_000;
const TIMEOUT = 10_000;
const HARD_CAP = 60_000;

function setup(timing: TimingSource = new ScriptedTiming()) {
	const clock = new ManualKeepaliveClock();
	const session = new FakeSession();
	let destroyedCallbacks = 0;
	startSessionKeepalive(
		session,
		timing,
		{ intervalMs: INTERVAL, timeoutMs: TIMEOUT, hardCapMs: HARD_CAP, clock },
		() => {
			destroyedCallbacks++;
		},
	);
	return { clock, session, destroyedCallbacks: () => destroyedCallbacks };
}

describe("连接保活的探测循环", () => {
	it("应答在时限内到：不销毁，下一轮在应答之后一个间隔再发", () => {
		const { clock, session } = setup();
		clock.advance(INTERVAL);
		expect(session.pings).toHaveLength(1);
		clock.advance(TIMEOUT - 100);
		session.ack(0);
		expect(session.destroyed).toBe(false);
		clock.advance(INTERVAL - 1);
		expect(session.pings).toHaveLength(1);
		clock.advance(1);
		expect(session.pings).toHaveLength(2);
		expect(session.destroyed).toBe(false);
	});

	it("应答晚于时限：销毁，迟到的应答之后什么也不发生", () => {
		const { clock, session, destroyedCallbacks } = setup();
		clock.advance(INTERVAL);
		clock.advance(TIMEOUT + 100);
		expect(session.destroyed).toBe(true);
		expect(destroyedCallbacks()).toBe(1);
		session.ack(0);
		clock.advance(10 * INTERVAL);
		expect(session.pings).toHaveLength(1);
		expect(clock.pending).toBe(0);
	});

	it("没有应答、也没有处理延迟：恰在时限到时销毁，不多等", () => {
		const { clock, session } = setup();
		clock.advance(INTERVAL);
		clock.advance(TIMEOUT - 1);
		expect(session.destroyed).toBe(false);
		clock.advance(1);
		expect(session.destroyed).toBe(true);
	});

	it("探测期间有一段时间没有被及时处理：扣掉之后满了才销毁", () => {
		// PING 在 10 s 发出；它之后的 2 s 到 5 s 没有被及时处理。
		const { clock, session } = setup(new ScriptedTiming([[12_000, 15_000]]));
		clock.advance(INTERVAL);
		clock.advance(TIMEOUT + 2_999);
		expect(session.destroyed).toBe(false);
		clock.advance(1);
		expect(session.destroyed).toBe(true);
	});

	it("探测期间的长时间无响应不算探测失败：不销毁，应答在恢复之后到仍然健康", () => {
		// PING 在 10 s 发出，截止 20 s；11 s 到 22 s 没有被及时处理，超时回调在 22 s 才被处理。
		const { clock, session } = setup(new ScriptedTiming([[11_000, 22_000]]));
		clock.advance(INTERVAL);
		clock.jumpTo(22_000);
		expect(session.destroyed).toBe(false);
		// 扣掉之后剩 1 s：还要再等 9 s，不是马上销毁，也不是永远不判。
		expect(clock.pending).toBe(1);
		clock.jumpTo(22_100);
		session.ack(0);
		clock.advance(INTERVAL);
		expect(session.destroyed).toBe(false);
		expect(session.pings).toHaveLength(2);
	});

	it("旧一轮迟到的应答不影响新一轮：不清它的定时器、不另起下一轮", () => {
		const { clock, session } = setup();
		clock.advance(INTERVAL);
		session.ack(0);
		// 应答之后只剩「下一轮」这一个定时器。
		expect(clock.pending).toBe(1);
		clock.advance(INTERVAL);
		expect(session.pings).toHaveLength(2);
		// 第 2 轮在途：它的超时定时器还在。
		expect(clock.pending).toBe(1);
		session.ack(0);
		expect(clock.pending).toBe(1);
		// 第 2 轮仍然在它的时限销毁（旧应答没有把它的定时器清掉）。
		clock.advance(TIMEOUT);
		expect(session.destroyed).toBe(true);
	});

	it("会话关闭之后迟到的应答和超时：不抛、不销毁、不留定时器", () => {
		const { clock, session, destroyedCallbacks } = setup();
		clock.advance(INTERVAL);
		session.emitClose();
		expect(clock.pending).toBe(0);
		expect(() => session.ack(0)).not.toThrow();
		expect(() => clock.advance(10 * INTERVAL)).not.toThrow();
		expect(session.destroyed).toBe(false);
		expect(destroyedCallbacks()).toBe(0);
		expect(clock.pending).toBe(0);
		expect(session.pings).toHaveLength(1);
	});

	it("一直被观测为没有被及时处理：单次探测到最长等待还是销毁", () => {
		const { clock, session } = setup({ awakeMs: () => 0 });
		clock.advance(INTERVAL);
		clock.advance(HARD_CAP - 1);
		expect(session.destroyed).toBe(false);
		clock.advance(1);
		expect(session.destroyed).toBe(true);
	});

	it("会话说它正在关闭（发不出探测）：循环结束，没有定时器残留", () => {
		const { clock, session } = setup();
		session.accepts = false;
		clock.advance(INTERVAL);
		expect(session.pings).toHaveLength(0);
		expect(session.destroyed).toBe(false);
		expect(clock.pending).toBe(0);
		clock.advance(10 * INTERVAL);
		expect(session.destroyed).toBe(false);
	});

	it("发探测时会话已经不能用（抛错）：循环结束，没有定时器残留", () => {
		const { clock, session } = setup();
		session.throws = true;
		clock.advance(INTERVAL);
		expect(session.destroyed).toBe(false);
		expect(clock.pending).toBe(0);
	});

	it("带错回来的应答（会话在销毁）：不算这一轮失败也不算成功，关闭之后没有定时器残留", () => {
		const { clock, session, destroyedCallbacks } = setup();
		clock.advance(INTERVAL);
		session.ack(0, new Error("cancelled"));
		expect(destroyedCallbacks()).toBe(0);
		session.emitClose();
		expect(clock.pending).toBe(0);
	});
});

describe("保活关闭连接时的日志", () => {
	const lines = () => {
		const written: string[] = [];
		let now = 0;
		const log = keepaliveLog(
			new SourceLogLimit(10_000, 100),
			(line) => written.push(line),
			() => now,
		);
		return { written, log, at: (ms: number) => (now = ms) };
	};

	it("同一个来源在窗口里只写一行，窗口过后带上省掉的次数", () => {
		const { written, log, at } = lines();
		for (let i = 0; i < 50; i++) log({ source: "10.0.0.7" });
		expect(written).toHaveLength(1);
		at(10_000);
		log({ source: "10.0.0.7" });
		expect(written).toHaveLength(2);
		expect(written[1]).toContain("之前还有 49 次没有写");
	});

	it("不同的来源各写各的；日志里只有来源地址", () => {
		const { written, log } = lines();
		log({ source: "10.0.0.7" });
		log({ source: "10.0.0.8" });
		expect(written).toEqual([
			"sfly: 来源地址 10.0.0.7 的连接没有应答探测，关闭这条连接",
			"sfly: 来源地址 10.0.0.8 的连接没有应答探测，关闭这条连接",
		]);
	});
});
