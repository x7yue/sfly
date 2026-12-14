// 不应命中：走注入的时钟；`new Date(…)` 带参数是从已算好的值构造，不是读现在；写明原因的放行。
import type { Clock } from "./clock.js";

export function usesTheSeam(clock: Clock) {
	const now = clock.now();
	const at = new Date(now.getTime() + 1_000);
	const timer = clock.setTimeout(() => undefined, 10);
	const ticker = clock.setInterval(() => undefined, 10);
	// biome-ignore lint/plugin/clock-seam: 日志时间戳要墙上时间，不是控制面的业务时间
	const logged = new Date();
	return [at, timer, ticker, logged];
}
