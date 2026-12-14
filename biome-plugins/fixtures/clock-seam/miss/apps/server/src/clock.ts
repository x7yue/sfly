// 不应命中：这个文件是接缝本身，真实时钟要调 Node 的计时器和 Date。
export interface Clock {
	now(): Date;
	setTimeout(callback: () => unknown, ms: number): unknown;
	setInterval(callback: () => unknown, ms: number): unknown;
}

export const systemClock: Clock = {
	now: () => new Date(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	setInterval: (callback, ms) => setInterval(callback, ms),
};
