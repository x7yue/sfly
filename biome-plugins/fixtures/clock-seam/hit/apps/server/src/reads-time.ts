// 应该命中：控制面源码直接读墙上时间、直接安排定时器。
export function reads() {
	// @hit
	const now = Date.now();
	// @hit
	const at = new Date();
	// @hit
	const timer = setTimeout(() => now.getTime(), 10);
	// @hit
	const ticker = setInterval(() => now.getTime(), 10);
	// @hit
	const onGlobal = globalThis.setTimeout(() => at.getTime(), 10);
	// @hit
	const tickGlobal = globalThis.setInterval(() => at.getTime(), 10);
	// @hit
	const onGlobalObject = global.setTimeout(() => at.getTime(), 10);
	// @hit
	const tickGlobalObject = global.setInterval(() => at.getTime(), 10);
	return [timer, ticker, onGlobal, tickGlobal, onGlobalObject, tickGlobalObject];
}
