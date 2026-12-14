// 后台定期任务的间隔（#961）：默认间隔不变；部署者设了最短间隔（`backgroundMinIntervalMs`，环境变量
// `SFLY_BACKGROUND_MIN_INTERVAL_SECONDS`）时，比它短的按它，长的不变，到点照样由真的计时器触发（`periodic` 的 setInterval）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_INTERVALS_MS, backgroundInterval } from "../src/background-intervals.js";
import type { Clock } from "../src/clock.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const started = vi.hoisted(() => ({ intervals: [] as number[] }));
vi.mock("../src/util/periodic.js", async (original) => {
	const real = await original<typeof import("../src/util/periodic.js")>();
	return {
		periodic: (
			clock: Clock,
			intervalMs: number,
			task: () => unknown,
			onError: (e: unknown) => void,
		) => {
			started.intervals.push(intervalMs);
			return real.periodic(clock, intervalMs, task, onError);
		},
	};
});

describe("后台定期任务的间隔", () => {
	let cp: TestControlPlane | undefined;
	afterEach(async () => {
		await cp?.close();
		cp = undefined;
		started.intervals = [];
	});

	it("默认间隔（main.ts 起的控制面不给各个任务的间隔，用的就是这些）", () => {
		expect(BACKGROUND_INTERVALS_MS).toEqual({
			peerKey: 30_000,
			sweep: 250,
			retention: 60_000,
			historyRuns: 60_000,
			metricFlush: 1000,
			feishu: 1000,
		});
	});

	it("最短间隔：比它短的按它，长的不变；没设时不变", () => {
		expect(backgroundInterval(250, undefined)).toBe(250);
		expect(backgroundInterval(250, 2000)).toBe(2000);
		expect(backgroundInterval(60_000, 2000)).toBe(60_000);
	});

	it("控制面的每个定期任务都按它：没设时是给的间隔，设了一小时之后都不短于一小时", async () => {
		cp = await startTestControlPlane();
		const given = [...started.intervals];
		expect(given).toHaveLength(Object.keys(BACKGROUND_INTERVALS_MS).length);
		await cp.close();
		started.intervals = [];

		cp = await startTestControlPlane({ backgroundMinIntervalMs: 3_600_000 });
		expect(started.intervals).toEqual(given.map((ms) => Math.max(ms, 3_600_000)));
	}, 60_000);
});
