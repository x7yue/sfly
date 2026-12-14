/**
 * 时钟：控制面里所有"现在几点"和"到点做某事"都从这里取（#419）。生产是真实时钟；测试注入手动时钟，
 * 推进它就能让到期的事情做完，不用等真实时间。
 *
 * 定时器的回调可以返回一个 Promise：手动时钟推进时等它做完再返回（真实时钟不管它）。
 */
export interface Clock {
	now(): Date;
	/** 到 `ms` 毫秒后调一次 `callback`。 */
	setTimeout(callback: () => unknown, ms: number): ClockTimer;
	/** 每隔 `ms` 毫秒调一次 `callback`。 */
	setInterval(callback: () => unknown, ms: number): ClockTimer;
}

export interface ClockTimer {
	/** 取消定时器；重复调用没有副作用。 */
	clear(): void;
	/** 不阻止进程退出（测试里的手动时钟忽略它）。 */
	unref(): void;
}

function wrap(timer: NodeJS.Timeout): ClockTimer {
	return {
		clear: () => clearTimeout(timer),
		unref: () => timer.unref(),
	};
}

export const systemClock: Clock = {
	now: () => new Date(),
	setTimeout: (callback, ms) => wrap(setTimeout(callback, ms)),
	setInterval: (callback, ms) => wrap(setInterval(callback, ms)),
};
