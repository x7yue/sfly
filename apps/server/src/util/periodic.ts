import type { Clock, ClockTimer } from "../clock.js";

/**
 * 周期扫描：每隔 intervalMs 调一次 task；上一次还没结束时跳过本次（不会叠加执行）。
 * 定时器走注入的时钟（#419）：测试推进手动时钟时，回调返回的 Promise 让推进等这一轮做完。
 * 定时器不阻止进程退出；`stop()` 停止定时器并等正在进行的那一次结束。
 */
export function periodic(
	clock: Clock,
	intervalMs: number,
	task: () => unknown,
	onError: (error: unknown) => void,
): { stop(): Promise<void> } {
	let running: Promise<void> | undefined;
	const timer: ClockTimer = clock.setInterval(() => {
		if (running) return;
		running = (async () => {
			try {
				await task();
			} catch (error) {
				onError(error);
			} finally {
				running = undefined;
			}
		})();
		return running;
	}, intervalMs);
	timer.unref();
	return {
		async stop() {
			timer.clear();
			await running;
		},
	};
}
