/**
 * 探测超时的判断用（连接保活，见 ./session-keepalive.ts）：控制面自己没有及时处理的时间，不算作对端没有应答。
 */

/** 探测和观测用的时钟和定时器：测试里换成手动推进的。 */
export interface KeepaliveClock {
	/** 单调时间（毫秒），不受系统时间改动影响。 */
	now(): number;
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export const realKeepaliveClock: KeepaliveClock = {
	now: () => performance.now(),
	// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
	set: (callback, ms) => setTimeout(callback, ms),
	clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** 观测间隔。 */
export const OBSERVE_INTERVAL_MS = 250;
/** 观测触发比预期晚到这么多以上，才记一段。 */
export const NO_RESPONSE_MIN_MS = 200;

/** 一段时间里扣掉没有被及时处理的时间之后剩下的（毫秒）。 */
export interface TimingSource {
	awakeMs(from: number, to: number): number;
}

export interface ProbeTiming extends TimingSource {
	stop(): void;
}

/** 区间 [a, b] 和 [from, to] 重叠的长度。 */
const overlap = (a: number, b: number, from: number, to: number) =>
	Math.max(0, Math.min(b, to) - Math.max(a, from));

/**
 * 开始观测。`retainMs` 之前的时间段不再保留（比一次探测最长的等待长就够）。
 * 观测定时器 `unref`：它不该让进程活着。
 */
export function startProbeTiming(clock: KeepaliveClock, retainMs: number): ProbeTiming {
	/** 没有被及时处理的时间段 [开始, 结束]，按时间先后。 */
	let segments: Array<[number, number]> = [];
	let lastObserved = clock.now();
	let stopped = false;
	let handle: unknown;

	const arm = () => {
		handle = clock.set(observe, OBSERVE_INTERVAL_MS);
		// 真实的定时器可以 unref；测试里手动推进的定时器没有这个方法。
		(handle as { unref?: () => void } | undefined)?.unref?.();
	};
	const observe = () => {
		if (stopped) return;
		const now = clock.now();
		if (now - lastObserved - OBSERVE_INTERVAL_MS > NO_RESPONSE_MIN_MS) {
			segments.push([lastObserved + OBSERVE_INTERVAL_MS, now]);
		}
		lastObserved = now;
		segments = segments.filter(([, end]) => now - end <= retainMs);
		arm();
	};
	arm();

	return {
		awakeMs(from, to) {
			const now = clock.now();
			let lost = 0;
			for (const [start, end] of segments) lost += overlap(start, end, from, to);
			// 还没有结束的一段：观测定时器此刻还没被处理，也要算进去，探测的超时先于观测被处理时才不漏。
			if (now - lastObserved > OBSERVE_INTERVAL_MS + NO_RESPONSE_MIN_MS) {
				lost += overlap(lastObserved + OBSERVE_INTERVAL_MS, now, from, to);
			}
			return Math.max(0, to - from - lost);
		},
		stop() {
			stopped = true;
			clock.clear(handle);
		},
	};
}
