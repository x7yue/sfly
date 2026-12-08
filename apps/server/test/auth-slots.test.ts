import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthBorrowGate } from "../src/db/auth-gate.js";
import { DB_POOL_MAX } from "../src/db/database.js";
import { HANDSHAKE_BUSY_MESSAGE } from "../src/db/engine-waits.js";
import {
	AUTH_POOL_MARGIN,
	type AuthGrant,
	AuthSlots,
	authHoldMaxMs,
	DEFAULT_AUTH_SLOTS,
	type SlotRequest,
} from "../src/gateway/auth-slots.js";
import { CONNECTION_SMALL_MESSAGE_BYTES } from "../src/gateway/connection-budget.js";
import { eventually } from "./support/eventually.js";
import { gatewayConstant } from "./support/gateway-source-constant.js";
import { startFixture } from "./support/h2c-handshake.js";
import { SlotClock, settle, type Watched, watch } from "./support/slot-clock.js";

const SMALL = 1000;
const LARGE = CONNECTION_SMALL_MESSAGE_BYTES + 1;
const T_MS = gatewayConstant("AGENT_HANDSHAKE_TIMEOUT_MS");
const READ_MS = 500;
const HOLD_MS = authHoldMaxMs();

interface Asked {
	request: SlotRequest;
	state: Watched;
}

const setup = (options: { slots?: number; reservedSmall?: number } = {}) => {
	const clock = new SlotClock();
	const slots = new AuthSlots({
		...DEFAULT_AUTH_SLOTS,
		...options,
		now: clock.now,
		timers: clock.timers,
	});
	const ask = (source: string, size = SMALL, deadlineAt = clock.now() + T_MS): Asked => {
		const request = slots.request({ source, size, deadlineAt });
		return { request, state: watch(request.granted) };
	};
	const take = async (source: string, size = SMALL): Promise<AuthGrant> => {
		const asked = ask(source, size);
		await settle();
		expect(asked.state.outcome).toBe("granted");
		return asked.state.grant as AuthGrant;
	};
	return { clock, slots, ask, take };
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
});

describe("握手的受理", () => {
	it("没有别的客户端时一个客户端的握手都能马上受理", async () => {
		const { slots, ask } = setup();
		const asked = Array.from({ length: slots.slots + 1 }, () => ask("a"));
		await settle();
		expect(asked.map((entry) => entry.state.outcome)).toEqual([
			...Array.from({ length: slots.slots }, () => "granted"),
			"pending",
		]);
		expect(slots.held("a")).toBe(slots.slots);
		expect(slots.waiting).toBe(1);
	});

	it("正在处理的客户端让位给还没被处理的客户端", async () => {
		const { slots, ask, take } = setup();
		const a = await take("a");
		const b = await take("b");
		const x = await take("x");
		const y = await take("y");
		const a2 = ask("a");
		const b2 = ask("b");
		const c = ask("c");
		x.release();
		await settle();
		expect(c.state.outcome).toBe("granted");
		expect(a2.state.outcome).toBe("pending");
		expect(b2.state.outcome).toBe("pending");
		expect(slots.held("c")).toBe(1);
		y.release();
		await settle();
		expect(a2.state.outcome).toBe("granted");
		expect(b2.state.outcome).toBe("pending");
		a.release();
		b.release();
	});

	it("同一客户端排在前面的请求不会挡住别的客户端", async () => {
		const { ask, take } = setup();
		await take("a");
		const h1 = await take("h1");
		const h2 = await take("h2");
		await take("h3");
		const a2 = ask("a");
		const a3 = ask("a");
		const a4 = ask("a");
		const b = ask("b");
		h1.release();
		await settle();
		expect(b.state.outcome).toBe("granted");
		expect([a2, a3, a4].map((entry) => entry.state.outcome)).toEqual([
			"pending",
			"pending",
			"pending",
		]);
		h2.release();
		await settle();
		expect(a2.state.outcome).toBe("granted");
		expect(a3.state.outcome).toBe("pending");
	});

	it("同一客户端的请求按先后顺序被受理", async () => {
		const { ask, take } = setup();
		const holders = [await take("h1"), await take("h2"), await take("h3"), await take("h4")];
		const first = ask("a");
		const second = ask("a");
		holders[0]?.release();
		await settle();
		expect(first.state.outcome).toBe("granted");
		expect(second.state.outcome).toBe("pending");
		holders[1]?.release();
		await settle();
		expect(second.state.outcome).toBe("granted");
	});

	it("各客户端的握手公平地被受理", async () => {
		const { ask, take } = setup();
		const fill = [await take("f1"), await take("f2"), await take("f3"), await take("f4")];
		const order: string[] = [];
		const track = (source: string) => {
			const entry = ask(source);
			entry.request.granted.then(
				() => order.push(source),
				() => {},
			);
			return entry;
		};
		const a1 = track("a");
		const a2 = track("a");
		const b1 = track("b");
		const b2 = track("b");
		const c1 = track("c");
		const c2 = track("c");
		for (const holder of fill) {
			holder.release();
			await settle();
		}
		expect(order).toEqual(["a", "b", "c", "a"]);
		(a1.state.grant as AuthGrant).release();
		await settle();
		expect(order).toEqual(["a", "b", "c", "a", "b"]);
		(b1.state.grant as AuthGrant).release();
		await settle();
		expect(order).toEqual(["a", "b", "c", "a", "b", "c"]);
		for (const entry of [a2, b2, c1, c2]) expect(entry.state.outcome).toBe("granted");
	});

	it("正在处理的握手更少的客户端优先", async () => {
		const { slots, ask, take } = setup();
		await take("a");
		const f1 = await take("f1");
		await take("f2");
		await take("f3");
		const a2 = ask("a");
		const b1 = ask("b");
		f1.release();
		await settle();
		expect(b1.state.outcome === "granted" && a2.state.outcome === "pending").toBe(true);
		expect(slots.held("b")).toBe(1);
	});

	it("新客户端不断到来时，已在处理的客户端的后续请求持续让位", async () => {
		const { ask, take } = setup();
		await take("a");
		const fill = [await take("f1"), await take("f2"), await take("f3")];
		const a2 = ask("a");
		const fresh: Asked[] = [];
		for (let i = 0; i < 3; i++) {
			const entry = ask(`n${i}`);
			fresh.push(entry);
			fill[i]?.release();
			await settle();
			expect(entry.state.outcome).toBe("granted");
			expect(a2.state.outcome).toBe("pending");
		}
		(fresh[0]?.state.grant as AuthGrant).release();
		await settle();
		expect(a2.state.outcome).toBe("granted");
	});

	it("较大的握手不会挤占普通握手", async () => {
		const { slots, ask, take } = setup();
		await take("l1", LARGE);
		await take("l2", LARGE);
		const l3 = ask("l3", LARGE);
		await settle();
		expect(slots.inUse).toBe(2);
		expect(l3.state.outcome).toBe("pending");
		const s1 = ask("s1");
		await settle();
		expect(s1.state.outcome).toBe("granted");
		expect(l3.state.outcome).toBe("pending");
		expect(slots.inUseLarge).toBe(slots.largeLimit);
	});

	it("较大的握手排队时普通握手仍能完成", async () => {
		const { ask, take } = setup();
		const l1 = await take("l1", LARGE);
		await take("l2", LARGE);
		const s1 = await take("s1");
		await take("s2");
		const l3 = ask("l3", LARGE);
		const s3 = ask("s3");
		s1.release();
		await settle();
		expect(s3.state.outcome).toBe("granted");
		expect(l3.state.outcome).toBe("pending");
		l1.release();
		await settle();
		expect(l3.state.outcome).toBe("granted");
	});

	it("排在前面的较大握手暂时不能处理时，同一客户端后面的普通握手照常被受理", async () => {
		const { ask, take } = setup();
		await take("l1", LARGE);
		await take("l2", LARGE);
		const big = ask("a", LARGE);
		const normal = ask("a");
		await settle();
		expect(big.state.outcome).toBe("pending");
		expect(normal.state.outcome).toBe("granted");
	});
});

describe("握手处理完成之后", () => {
	it("同一个握手重复结束不会影响别人的握手", async () => {
		const { slots, ask, take } = setup();
		const first = await take("a");
		const rest = [await take("b"), await take("c"), await take("d")];
		const waiting = ask("e");
		first.release();
		await settle();
		expect(waiting.state.outcome).toBe("granted");
		const queued = ask("f");
		first.release();
		first.release();
		await settle();
		expect(queued.state.outcome).toBe("pending");
		expect(slots.inUse).toBe(slots.slots);
		expect(slots.held("e")).toBe(1);
		expect(slots.held("a")).toBe(0);
		for (const grant of rest) grant.release();
	});

	it("处理完成之后各项读数回到空闲", async () => {
		const { slots, take } = setup();
		const grants = [await take("a"), await take("b", LARGE)];
		for (const grant of grants) grant.release();
		expect(slots.inUse).toBe(0);
		expect(slots.inUseLarge).toBe(0);
		expect(slots.held("a")).toBe(0);
		expect(slots.waiting).toBe(0);
	});
});

describe("握手的等待与超时", () => {
	it("等待太久的请求被拒绝，不再等待", async () => {
		const { clock, slots, ask, take } = setup();
		const holders = [await take("h1"), await take("h2"), await take("h3"), await take("h4")];
		const waiting = ask("a");
		clock.advance(T_MS - 1);
		await settle();
		expect(waiting.state.outcome).toBe("pending");
		clock.advance(1);
		await settle();
		expect(waiting.state.outcome).toBe("expired");
		expect(slots.waiting).toBe(0);
		const later = ask("b");
		holders[0]?.release();
		await settle();
		expect(later.state.outcome).toBe("granted");
		expect(waiting.state.outcome).toBe("expired");
	});

	it("取消等待中的请求后它不会再被受理", async () => {
		const { slots, ask, take } = setup();
		const holders = [await take("h1"), await take("h2"), await take("h3"), await take("h4")];
		const cancelled = ask("a");
		const other = ask("b");
		cancelled.request.cancel();
		await settle();
		expect(cancelled.state.outcome).toBe("cancelled");
		expect(slots.waitingFor("a")).toBe(0);
		holders[0]?.release();
		await settle();
		expect(other.state.outcome).toBe("granted");
		expect(slots.held("a")).toBe(0);
		cancelled.request.cancel();
	});

	it("已经过期的请求立即被拒绝", async () => {
		const { clock, slots, ask } = setup();
		const entry = ask("a", SMALL, clock.now());
		await settle();
		expect(entry.state.outcome).toBe("expired");
		expect(slots.waiting).toBe(0);
		expect(slots.inUse).toBe(0);
		expect(clock.timerCount).toBe(0);
	});

	it("没有人等待结果的请求被拒绝时不产生未处理的拒绝", async () => {
		const { clock, slots, take } = setup();
		for (const source of ["h1", "h2", "h3", "h4"]) await take(source);
		slots.request({ source: "a", size: SMALL, deadlineAt: clock.now() + 10 });
		const cancelled = slots.request({ source: "b", size: SMALL, deadlineAt: clock.now() + T_MS });
		cancelled.cancel();
		clock.advance(20);
		await settle();
		await new Promise((resolve) => setImmediate(resolve));
		expect(unhandled).toEqual([]);
	});

	it("几条请求同时过期时各自离开且不影响别的请求", async () => {
		const { clock, slots, ask, take } = setup();
		const holders = [await take("h1"), await take("h2"), await take("h3"), await take("h4")];
		const deadlineAt = clock.now() + 2000;
		const expiring = [
			ask("a", SMALL, deadlineAt),
			ask("b", SMALL, deadlineAt),
			ask("c", SMALL, deadlineAt),
		];
		const staying = ask("d", SMALL, clock.now() + T_MS);
		clock.advance(2000);
		await settle();
		expect(expiring.map((entry) => entry.state.outcome)).toEqual(["expired", "expired", "expired"]);
		expect(staying.state.outcome).toBe("pending");
		expect(slots.waiting).toBe(1);
		holders[0]?.release();
		await settle();
		expect(staying.state.outcome).toBe("granted");
		expect(slots.held("a") + slots.held("b") + slots.held("c")).toBe(0);
	});

	it("已经过期的请求不会被受理", async () => {
		const { clock, ask, take } = setup();
		const holders = [await take("h1"), await take("h2"), await take("h3"), await take("h4")];
		const stale = ask("a", SMALL, clock.now() + 100);
		const live = ask("b");
		clock.jump(clock.now() + 200);
		holders[0]?.release();
		await settle();
		expect(stale.state.outcome).toBe("expired");
		expect(live.state.outcome).toBe("granted");
	});

	it("认证不会超过请求本身的期限", async () => {
		const { clock, ask, take } = setup();
		const wide = await take("a");
		expect(wide.deadlineAt).toBe(clock.now() + DEFAULT_AUTH_SLOTS.authWindowMs);
		expect(wide.source).toBe("a");
		expect(wide.large).toBe(false);
		clock.advance(50);
		const narrow = ask("b", LARGE, clock.now() + 300);
		await settle();
		expect(narrow.state.grant?.deadlineAt).toBe(clock.now() + 300);
		expect(narrow.state.grant?.large).toBe(true);
	});

	it("已经受理的请求之后取消不受影响", async () => {
		const { slots, ask } = setup();
		const entry = ask("a");
		await settle();
		entry.request.cancel();
		expect(slots.inUse).toBe(1);
		entry.state.grant?.release();
		expect(slots.inUse).toBe(0);
	});

	it("已经受理的请求不再等待", async () => {
		const { clock, take } = setup();
		await take("a");
		expect(clock.timerCount).toBe(0);
	});
});

describe("握手受理的配置", () => {
	it("默认配置不会占满数据库连接", () => {
		expect(AUTH_POOL_MARGIN).toBe(6);
		expect(DEFAULT_AUTH_SLOTS.slots).toBeLessThan(DB_POOL_MAX);
		expect(DB_POOL_MAX - DEFAULT_AUTH_SLOTS.slots).toBeGreaterThanOrEqual(AUTH_POOL_MARGIN);
	});

	it("配置超出数据库连接允许的范围时创建失败", () => {
		const limit = DB_POOL_MAX - AUTH_POOL_MARGIN;
		expect(() => new AuthSlots({ slots: limit, reservedSmall: 1 })).not.toThrow();
		expect(() => new AuthSlots({ slots: limit + 1, reservedSmall: 1 })).toThrow();
	});

	it("无效的配置被拒绝", () => {
		expect(() => new AuthSlots({ slots: 0 })).toThrow();
		expect(() => new AuthSlots({ slots: 4, reservedSmall: 4 })).toThrow();
		expect(() => new AuthSlots({ slots: 4, reservedSmall: -1 })).toThrow();
	});

	it("握手受理和数据库借用的上限一致", () => {
		const slots = new AuthSlots();
		expect(slots.gate).toBeInstanceOf(AuthBorrowGate);
		expect(slots.gate.max).toBe(slots.slots);
		expect(slots.gate).toBe(slots.gate);
	});
});

describe("繁忙时的等待", () => {
	const sources = DEFAULT_AUTH_SLOTS.slots;
	const rounds = (others: number, perRound: number) => Math.ceil((others + 1) / perRound);

	let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
	afterEach(async () => {
		await fixture?.close();
		fixture = undefined;
	});

	/** 新客户端的握手是一条真实的握手流：结果取自握手自己的判定，不由测试另写。 */
	const simulate = async (others: number) => {
		const { clock, slots, ask, take } = setup();
		const initial = [];
		for (let i = 0; i < sources; i++) initial.push(await take(`busy${i}`));
		for (const grant of initial) clock.timers.set(() => grant.release(), HOLD_MS);
		const deadlineAt = clock.now() + T_MS - READ_MS;
		const grantedAt = new Map<string, number>();
		let mineState: Watched | undefined;
		let authenticated: boolean | undefined;
		let completedAt: number | undefined;
		const watchGrant = (source: string, entry: Asked) => {
			entry.request.granted.then(
				(grant) => {
					grantedAt.set(source, clock.now());
					clock.timers.set(() => grant.release(), HOLD_MS);
				},
				() => {},
			);
		};
		for (let i = 0; i < others; i++) watchGrant(`other${i}`, ask(`other${i}`, SMALL, deadlineAt));
		await settle();
		const started = await startFixture({
			now: clock.now,
			timers: clock.timers,
			requestMs: T_MS - READ_MS,
			slots: {
				get busy() {
					return slots.busy;
				},
				request: (request) => {
					const asked = slots.request(request);
					mineState = watch(asked.granted);
					asked.granted.then(
						() => {
							grantedAt.set("mine", clock.now());
							const handshake = started.seen.request;
							handshake?.beginAuth();
							// 认证用满名额的有效期，在有效期的最后一刻完成。
							clock.timers.set(() => {
								authenticated = handshake?.markAuthenticated();
							}, DEFAULT_AUTH_SLOTS.authWindowMs - 1);
							clock.timers.set(() => {
								completedAt = clock.now();
								handshake?.endAuth();
							}, HOLD_MS);
						},
						() => {},
					);
					return asked;
				},
			},
		});
		fixture = started;
		const client = started.openHello();
		const hello = Buffer.alloc(45);
		hello.writeUInt32BE(40, 1);
		client.stream.write(hello);
		await eventually(() => expect(started.seen.request?.reader.state).toBe("waiting-for-slot"));
		const outcome = () => mineState?.outcome ?? "pending";
		for (
			let guard = 0;
			guard < 10_000 && !grantedAt.has("mine") && outcome() === "pending";
			guard++
		) {
			const next = clock.nextAt;
			if (next === undefined) break;
			clock.advanceTo(next);
			await settle();
		}
		for (let guard = 0; guard < 10_000 && completedAt === undefined; guard++) {
			const next = clock.nextAt;
			if (next === undefined) break;
			clock.advanceTo(next);
			await settle();
		}
		return {
			outcome,
			grantedAt: grantedAt.get("mine"),
			completedAt,
			authenticated: () => authenticated,
			finalized: started.seen.finalized,
			client,
			slots,
		};
	};

	it("别的客户端都在等时，新客户端的握手也能及时完成", async () => {
		const others = 15;
		const { outcome, grantedAt, completedAt, authenticated, finalized, client } =
			await simulate(others);
		expect(outcome()).toBe("granted");
		expect(authenticated()).toBe(true);
		expect(finalized).toEqual([]);
		expect(client.status).toBeUndefined();
		expect(completedAt).toBe((grantedAt as number) + HOLD_MS);
		const bound = rounds(others, DEFAULT_AUTH_SLOTS.slots) * HOLD_MS;
		expect(grantedAt).toBeLessThanOrEqual(bound);
		const completion = (grantedAt as number) + HOLD_MS + READ_MS;
		const guarantee = READ_MS + (rounds(others, DEFAULT_AUTH_SLOTS.slots) + 1) * HOLD_MS;
		expect(completion).toBeLessThanOrEqual(guarantee);
		expect(completion).toBeLessThanOrEqual(T_MS);
	});

	it("别的客户端足够多时，新客户端的握手来不及完成", async () => {
		const others = 20;
		const { grantedAt, authenticated, finalized, client } = await simulate(others);
		expect(finalized.map((f) => [f.reason, f.response])).toEqual([
			["expired", "unavailable-written"],
		]);
		expect(authenticated()).not.toBe(true);
		await eventually(() => expect(client.status).toBe("14"));
		expect(client.message).toBe(HANDSHAKE_BUSY_MESSAGE);
		const guarantee = READ_MS + (rounds(others, DEFAULT_AUTH_SLOTS.slots) + 1) * HOLD_MS;
		expect(guarantee).toBeGreaterThan(T_MS);
		expect(grantedAt).toBeLessThanOrEqual(rounds(others, DEFAULT_AUTH_SLOTS.slots) * HOLD_MS);
		expect((grantedAt as number) + DEFAULT_AUTH_SLOTS.authWindowMs).toBeGreaterThan(T_MS - READ_MS);
	});
});
