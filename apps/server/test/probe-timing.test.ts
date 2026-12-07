// 探测的处理延迟观测：时间段的记录、没有结束的一段、保留期、停下之后没有定时器。
import { describe, expect, it } from "vitest";
import {
	NO_RESPONSE_MIN_MS,
	OBSERVE_INTERVAL_MS,
	startProbeTiming,
} from "../src/gateway/probe-timing.js";
import { ManualKeepaliveClock } from "./support/manual-keepalive-clock.js";

describe("探测的处理延迟观测", () => {
	it("一直及时处理：剩下的时间就是经过的时间", () => {
		const clock = new ManualKeepaliveClock();
		const timing = startProbeTiming(clock, 120_000);
		clock.advance(5_000);
		expect(timing.awakeMs(0, 5_000)).toBe(5_000);
	});

	it("观测的定时器晚到：晚的这一段从经过的时间里扣掉", () => {
		const clock = new ManualKeepaliveClock();
		const timing = startProbeTiming(clock, 120_000);
		clock.advance(1_000);
		clock.jumpTo(4_000);
		// 上一次观测在 1000，预期 1250 触发，实际 4000：1250 到 4000 没有被及时处理。
		expect(timing.awakeMs(1_000, 4_000)).toBe(250);
		expect(timing.awakeMs(0, 4_000)).toBe(1_250);
		// 区间只和这一段重叠一部分。
		expect(timing.awakeMs(2_000, 3_000)).toBe(0);
		expect(timing.awakeMs(3_000, 5_000)).toBe(1_000);
	});

	it("比最小值小的晚到不记", () => {
		const clock = new ManualKeepaliveClock();
		const timing = startProbeTiming(clock, 120_000);
		clock.jumpTo(OBSERVE_INTERVAL_MS + NO_RESPONSE_MIN_MS);
		expect(timing.awakeMs(0, OBSERVE_INTERVAL_MS + NO_RESPONSE_MIN_MS)).toBe(
			OBSERVE_INTERVAL_MS + NO_RESPONSE_MIN_MS,
		);
	});

	it("还没有结束的一段也算：观测的定时器此刻还没被处理", () => {
		const clock = new ManualKeepaliveClock();
		const timing = startProbeTiming(clock, 120_000);
		clock.advance(1_000);
		// 时间走到 6000 但定时器没被触发（还没被处理）：1250 到 6000 已经没有被及时处理。
		(clock as unknown as { now: () => number }).now = () => 6_000;
		expect(timing.awakeMs(1_000, 6_000)).toBe(250);
	});

	it("超过保留期的段不再保留；停下之后没有定时器", () => {
		const clock = new ManualKeepaliveClock();
		const timing = startProbeTiming(clock, 10_000);
		clock.jumpTo(3_000);
		expect(timing.awakeMs(0, 3_000)).toBe(250);
		clock.advance(20_000);
		// 3000 之前的那段已经过了保留期。
		expect(timing.awakeMs(0, 3_000)).toBe(3_000);
		timing.stop();
		expect(clock.pending).toBe(0);
		clock.advance(10_000);
		expect(clock.pending).toBe(0);
	});
});
