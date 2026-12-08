import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema } from "@sfly/proto";
import { describe, expect, it } from "vitest";
import { DEFAULT_AUTH_WAITS } from "../src/db/auth-transaction.js";
import { AuthSlots, authHoldMaxMs, DEFAULT_AUTH_SLOTS } from "../src/gateway/auth-slots.js";
import {
	CONNECTION_DECODE_FACTOR,
	ConnectionBudget,
	connectionCost,
	DEFAULT_CONNECTION_BUDGET,
	GATEWAY_BINARY_OPTIONS,
} from "../src/gateway/connection-budget.js";
import { AGENT_MAX_PREHANDSHAKE_PER_SOURCE } from "../src/gateway/prehandshake-limits.js";
import { gatewayConstant } from "./support/gateway-source-constant.js";
import { SlotClock, settle } from "./support/slot-clock.js";

const MiB = 1024 * 1024;
const { floorBytes, sharedBytes, perSourceBytes, smallMessageBytes } = DEFAULT_CONNECTION_BUDGET;
const FACTOR = CONNECTION_DECODE_FACTOR;
const HELLO_MAX = Math.floor(perSourceBytes / FACTOR);
const TYPICAL_HELLO_FRAME = typicalHelloBytes();
const PREFIX = 5;
const T_MS = gatewayConstant("AGENT_HANDSHAKE_TIMEOUT_MS");
const SAME_SOURCE_CONNECTIONS = AGENT_MAX_PREHANDSHAKE_PER_SOURCE;

/** 一个普通 Agent 的握手，按线上同样的方式编码。 */
function typicalHelloBytes(): number {
	const metadata = `{"pad":"${"x".repeat(5977 - 10)}"}`;
	const body = create(AgentMessageSchema, {
		body: {
			case: "hello",
			value: {
				name: "agent-01",
				token: `sfly_${"a".repeat(48)}`,
				agentVersion: "0.6.0",
				os: "linux",
				arch: "x86_64",
				slots: 4,
				installedPackages: Array.from({ length: 30 }, (_, i) => ({
					name: `sfly-node-package-${i}`,
					version: "1.2.3",
				})),
				devPackages: [
					{ name: "dev-pkg-0", source: "/home/user/work/dev-pkg-0", metadataJson: metadata },
				],
				runningTasks: [0, 1].map((i) => ({
					taskId: `123e4567-e89b-12d3-a456-42661417${String(i).padStart(4, "0")}`,
					attempt: 1,
					started: true,
				})),
				agentTimeUnixMs: 1n,
				monotonicMs: 1n,
				capabilities: [
					{ name: "files", version: 1 },
					{ name: "exec", version: 1 },
				],
				peer: { port: 7000, publicAddress: "agent-01.example.internal" },
			},
		},
	});
	return toBinary(AgentMessageSchema, body).length;
}

const small = { floorBytes: 100, sharedBytes: 300, smallMessageBytes: 10, perSourceBytes: 250 };

describe("握手的内存占用", () => {
	it("已收到的内容随握手结束全部归还", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("10.0.0.1");
		claim.begin(1000);
		expect(claim.read(1005)).toBe(true);
		expect(claim.reserveDecode(1000)).toBe(true);
		expect(budget.used).toBeGreaterThan(0);
		claim.release();
		expect(budget.used).toBe(0);
		expect(budget.floorUsed).toBe(0);
		expect(budget.sharedUsed).toBe(0);
		expect(budget.usedBy("10.0.0.1")).toBe(0);
		expect(budget.sourceCount).toBe(0);
	});

	it("正常的握手可以完成", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("a");
		const d = 7000;
		claim.begin(d);
		expect(claim.read(PREFIX + d)).toBe(true);
		const before = budget.used;
		expect(before).toBe(PREFIX + d);
		expect(claim.reserveDecode(d)).toBe(true);
		expect(budget.used - before).toBe(d * (FACTOR - 1));
		expect(budget.used).toBe(PREFIX + d * FACTOR);
		claim.release();
		expect(budget.used).toBe(0);
	});

	it("分几次到达的握手也能完成", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("a");
		claim.begin(100_000);
		for (let i = 0; i < 5; i++) expect(claim.read(1000)).toBe(true);
		expect(budget.used).toBe(5000);
		expect(claim.held).toBe(5000);
		claim.release();
	});

	it("重复归还不影响别的连接", () => {
		const budget = new ConnectionBudget();
		const first = budget.stream("a");
		const second = budget.stream("a");
		first.begin(100);
		second.begin(100);
		first.read(100);
		second.read(100);
		first.release();
		first.release();
		expect(budget.used).toBe(100);
		expect(budget.usedBy("a")).toBe(100);
		second.release();
		expect(budget.used).toBe(0);
	});

	it("握手结束之后不再占用内存", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("a");
		claim.begin(10);
		claim.release();
		expect(claim.read(1)).toBe(false);
		expect(claim.reserveDecode(1)).toBe(false);
		expect(claim.begin(1)).toBe(false);
		expect(budget.used).toBe(0);
		expect(budget.sourceCount).toBe(0);
	});

	it("同一条握手重复处理不会多占用", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("a");
		claim.begin(1000);
		claim.read(1005);
		expect(claim.reserveDecode(1000)).toBe(true);
		const used = budget.used;
		expect(claim.reserveDecode(1000)).toBe(true);
		expect(budget.used).toBe(used);
	});

	it("没有收到内容的握手处理也不占用内存", () => {
		const budget = new ConnectionBudget();
		const claim = budget.stream("a");
		claim.begin(0);
		expect(claim.reserveDecode(0)).toBe(true);
		expect(budget.used).toBe(0);
		expect(budget.sourceCount).toBe(0);
	});

	it("无效的数值直接报错", () => {
		const claim = new ConnectionBudget().stream("a");
		expect(() => claim.read(-1)).toThrow();
		expect(() => claim.read(1.5)).toThrow();
		expect(() => claim.reserveDecode(Number.NaN)).toThrow();
		expect(() => claim.begin(-1)).toThrow();
	});

	it("握手被拒绝时不留下占用", () => {
		const budget = new ConnectionBudget({
			floorBytes: 0,
			sharedBytes: 1000,
			smallMessageBytes: 10,
			perSourceBytes: 1000,
		});
		const claim = budget.stream("a");
		claim.begin(100);
		expect(claim.read(105)).toBe(true);
		const used = budget.used;
		const shared = budget.sharedUsed;
		expect(claim.reserveDecode(100)).toBe(false);
		expect(budget.used).toBe(used);
		expect(budget.sharedUsed).toBe(shared);
		expect(budget.usedBy("a")).toBe(used);
		expect(claim.held).toBe(used);
		claim.release();
		expect(budget.used).toBe(0);
	});

	it("较大的握手也能完成", () => {
		const budget = new ConnectionBudget(small);
		const filler = budget.stream("f");
		filler.begin(1);
		expect(filler.read(95)).toBe(true);
		expect(budget.floorUsed).toBe(95);
		const claim = budget.stream("a");
		claim.begin(5);
		expect(claim.reserveDecode(5)).toBe(true);
		expect(budget.floorUsed).toBe(95);
		expect(budget.sharedUsed).toBe(5 * (FACTOR - 1));
		const next = budget.stream("b");
		next.begin(1);
		expect(next.reserveDecode(1)).toBe(true);
		expect(budget.floorUsed).toBe(95);
		expect(budget.sharedUsed).toBe(5 * (FACTOR - 1) + (FACTOR - 1));
	});

	it("较大的握手不影响普通握手", () => {
		const budget = new ConnectionBudget({
			floorBytes: 1000,
			sharedBytes: 1000,
			smallMessageBytes: 10,
			perSourceBytes: 5000,
		});
		const first = budget.stream("a");
		first.begin(20);
		expect(first.reserveDecode(20)).toBe(true);
		expect(budget.floorUsed).toBe(0);
		expect(budget.sharedUsed).toBe(20 * (FACTOR - 1));
		const second = budget.stream("b");
		second.begin(20);
		expect(second.reserveDecode(20)).toBe(false);
		expect(budget.floorUsed).toBe(0);
		const hello = budget.stream("c");
		hello.begin(10);
		expect(hello.reserveDecode(10)).toBe(true);
		expect(budget.floorUsed).toBe(10 * (FACTOR - 1));
	});

	it("没有说明大小的握手照常处理", () => {
		const budget = new ConnectionBudget(small);
		const claim = budget.stream("a");
		expect(claim.read(20)).toBe(true);
		expect(budget.floorUsed).toBe(0);
		expect(budget.sharedUsed).toBe(20);
	});

	it("较大的握手很多时，普通握手仍能完成", () => {
		const budget = new ConnectionBudget({
			floorBytes: 100,
			sharedBytes: 100,
			smallMessageBytes: 10,
			perSourceBytes: 100,
		});
		const holders = [budget.stream("a"), budget.stream("b")];
		for (const holder of holders) {
			holder.begin(50);
			expect(holder.read(50)).toBe(true);
		}
		expect(budget.sharedUsed).toBe(100);
		const hello = budget.stream("c");
		hello.begin(1);
		expect(hello.read(6)).toBe(true);
		expect(budget.floorUsed).toBe(6);
		const big = budget.stream("d");
		big.begin(50);
		expect(big.read(1)).toBe(false);
		expect(budget.used).toBe(106);
	});

	it("其他客户端的握手仍能完成", () => {
		const budget = new ConnectionBudget(small);
		const first = budget.stream("a");
		const second = budget.stream("a");
		first.begin(5);
		second.begin(5);
		expect(first.read(150)).toBe(true);
		expect(second.read(100)).toBe(true);
		expect(second.read(1)).toBe(false);
		const other = budget.stream("b");
		other.begin(5);
		expect(other.read(1)).toBe(true);
		expect(budget.usedBy("a")).toBe(250);
		expect(budget.sourceCount).toBe(2);
		first.release();
		expect(budget.usedBy("a")).toBe(100);
		second.release();
		other.release();
		expect(budget.sourceCount).toBe(0);
	});

	it("握手内容等于上限时通过而超过上限时被拒绝", () => {
		const budget = new ConnectionBudget();
		expect(budget.helloMaxBytes).toBe(699_050);
		expect(budget.helloMaxBytes).toBe(HELLO_MAX);
		const claim = budget.stream("a");
		expect(claim.begin(HELLO_MAX)).toBe(true);
		expect(claim.read(PREFIX + HELLO_MAX)).toBe(true);
		expect(claim.reserveDecode(HELLO_MAX)).toBe(true);
		expect(budget.usedBy("a")).toBeLessThanOrEqual(perSourceBytes);
		expect(claim.begin(HELLO_MAX + 1)).toBe(false);
		claim.release();
		const over = budget.stream("b");
		over.begin(HELLO_MAX + 1);
		expect(over.read(PREFIX + HELLO_MAX + 1)).toBe(true);
		expect(over.reserveDecode(HELLO_MAX + 1)).toBe(false);
	});

	it("相关的固定设置保持不变", () => {
		expect(connectionCost(1000)).toBe(1000 * FACTOR);
		expect(GATEWAY_BINARY_OPTIONS).toEqual({ readUnknownFields: false });
	});
});

describe("典型的握手", () => {
	it("与推算时用的大小一致", () => {
		expect(TYPICAL_HELLO_FRAME).toBe(7178);
	});

	it("典型的握手按实际编码的大小处理，仍能完成", async () => {
		const slotsRun = new AuthSlots();
		const request = slotsRun.request({
			source: "typical",
			size: TYPICAL_HELLO_FRAME,
			deadlineAt: performance.now() + 5000,
		});
		const grant = await request.granted;
		expect(grant.large).toBe(false);
		expect(TYPICAL_HELLO_FRAME).toBeLessThanOrEqual(smallMessageBytes);
		const budget = new ConnectionBudget();
		const claim = budget.stream("typical");
		claim.begin(TYPICAL_HELLO_FRAME);
		expect(claim.read(PREFIX + TYPICAL_HELLO_FRAME)).toBe(true);
		expect(claim.reserveDecode(TYPICAL_HELLO_FRAME)).toBe(true);
		expect(budget.used).toBe(PREFIX + TYPICAL_HELLO_FRAME * FACTOR);
		claim.release();
		grant.release();
	});
});

describe("默认配置下的承受能力", () => {
	const { slots, reservedSmall } = DEFAULT_AUTH_SLOTS;
	const largeSlots = slots - reservedSmall;
	const holdMaxS = authHoldMaxMs() / 1000;
	const lifeMaxS =
		T_MS / 1000 +
		(Math.max(DEFAULT_AUTH_WAITS.borrowMs, DEFAULT_AUTH_WAITS.statementMs) +
			DEFAULT_AUTH_WAITS.epsilonMs) /
			1000;
	const m2 = largeSlots * perSourceBytes + reservedSmall * FACTOR * smallMessageBytes;
	const extra = ((FACTOR - 1) / FACTOR) * m2;
	const lowerBound = (accounted: number) => (accounted - extra) / lifeMaxS / MiB;
	const fullAccounted = floorBytes + sharedBytes - 2 * (FACTOR - 1) * TYPICAL_HELLO_FRAME;
	const largeAccounted = sharedBytes - (FACTOR - 1) * (smallMessageBytes + 1);

	it("握手的最长处理时间与推算一致", () => {
		expect(holdMaxS).toBeCloseTo(
			(DEFAULT_AUTH_SLOTS.authWindowMs +
				Math.max(DEFAULT_AUTH_WAITS.borrowMs, DEFAULT_AUTH_WAITS.statementMs) +
				DEFAULT_AUTH_WAITS.epsilonMs) /
				1000,
			9,
		);
		expect(lifeMaxS).toBeGreaterThan(holdMaxS);
	});

	it("默认配置下握手仍能完成（一）", () => {
		expect(Math.ceil(fullAccounted / perSourceBytes)).toBeGreaterThanOrEqual(16);
	});

	it("默认配置下握手仍能完成（二）", () => {
		expect(Math.ceil(largeAccounted / perSourceBytes)).toBeGreaterThanOrEqual(12);
	});

	it("默认配置下握手仍能完成（三）", () => {
		expect(lowerBound(fullAccounted)).toBeGreaterThanOrEqual(40);
	});

	it("默认配置下握手仍能完成（四）", () => {
		expect(lowerBound(largeAccounted)).toBeGreaterThanOrEqual(30);
	});

	it("同一客户端的多条连接都能完成握手", () => {
		expect(floorBytes / (FACTOR * TYPICAL_HELLO_FRAME)).toBeGreaterThanOrEqual(
			SAME_SOURCE_CONNECTIONS,
		);
	});

	it("同时进行的握手占用的总量在预期内", async () => {
		expect(m2).toBeLessThanOrEqual(sharedBytes / 4);
		const clock = new SlotClock();
		const slotsRun = new AuthSlots({ ...DEFAULT_AUTH_SLOTS, now: clock.now, timers: clock.timers });
		const budget = new ConnectionBudget();
		const deadlineAt = clock.now() + T_MS;
		const holders: { size: number }[] = [];
		const admit = async (source: string, size: number, hold: boolean) => {
			const claim = budget.stream(source);
			claim.begin(size);
			expect(claim.read(PREFIX + size)).toBe(true);
			const request = slotsRun.request({ source, size, deadlineAt });
			await settle();
			if (!hold) return { claim, request, granted: false };
			const grant = await request.granted;
			expect(claim.reserveDecode(size)).toBe(true);
			holders.push({ size });
			return { claim, request, grant, granted: true };
		};
		const large1 = await admit("l1", HELLO_MAX, true);
		const large2 = await admit("l2", HELLO_MAX, true);
		const small1 = await admit("s1", smallMessageBytes, true);
		const small2 = await admit("s2", smallMessageBytes, true);
		const waiting = await admit("l3", HELLO_MAX, false);
		expect(slotsRun.inUse).toBe(slots);
		expect(slotsRun.waiting).toBe(1);

		const oneFold = holders.reduce((sum, holder) => sum + PREFIX + holder.size, 0);
		const waitingRead = PREFIX + HELLO_MAX;
		expect(budget.used - waitingRead).toBeLessThanOrEqual(oneFold + extra);
		expect(budget.used - waitingRead).toBe(
			oneFold + (FACTOR - 1) * holders.reduce((sum, holder) => sum + holder.size, 0),
		);

		small1.grant?.release();
		await settle();
		expect(slotsRun.waiting).toBe(1);
		large1.grant?.release();
		await settle();
		expect(slotsRun.waiting).toBe(0);
		expect(slotsRun.inUseLarge).toBe(largeSlots);
		for (const entry of [large1, large2, small1, small2, waiting]) entry.claim.release();
		expect(budget.used).toBe(0);
	});
});
