import { vi } from "vitest";
import { RunLogs } from "../../src/logs/run-log-pages.js";
import { Topics } from "../../src/sse/topics.js";
import type { ManualClock } from "./manual-clock.js";
import type { SseClient, SseEvent } from "./sse-client.js";

/** 流上到这一刻为止收到的业务事件（不含心跳）。 */
export async function businessEvents(stream: SseClient, clock: ManualClock): Promise<SseEvent[]> {
	clock.advance(1);
	const mark = clock.now().getTime();
	for (;;) {
		const beat = await stream.next<{ time: string }>("time");
		if (Date.parse(beat.data.time) >= mark) break;
	}
	return stream.received.filter((e) => e.event !== "time");
}

/**
 * 记下之后新建的订阅（它所在的 Topics 和主题）：测试可以往同一个主题发布一批行，只有仍然订阅着的一方收得到；
 * 返回的 `has` 说明这个主题此刻有没有订阅（取消订阅之后为 false）。
 */
export function tapSubscriptions() {
	const actual = Topics.prototype.subscribe;
	const live: Array<{ topics: Topics<unknown>; topic: string; active: boolean }> = [];
	vi.spyOn(Topics.prototype, "subscribe").mockImplementation(function (
		this: Topics<unknown>,
		topic: string,
		listener: (event: unknown) => void,
	) {
		const entry = { topics: this, topic, active: true };
		live.push(entry);
		const cancel = actual.call(this, topic, listener);
		return () => {
			entry.active = false;
			cancel();
		};
	});
	return {
		has: (topic: string) => live.some((e) => e.topic === topic && e.active),
		publish: (topic: string, event: unknown) => {
			for (const e of live) if (e.topic === topic) e.topics.publish(topic, event);
		},
	};
}

/** 运行日志流的队列每处理完一项（含因已停止而跳过的）就计一次：返回等到至少 `n` 项的函数。 */
export function observeRunLogQueue() {
	const actual = RunLogs.prototype.follow;
	let done = 0;
	const waiters = new Set<() => void>();
	vi.spyOn(RunLogs.prototype, "follow").mockImplementation(function (
		this: RunLogs,
		runId,
		request,
		emit,
		onError,
	) {
		return actual.call(
			this,
			runId,
			{
				...request,
				settled: () => {
					done += 1;
					for (const wake of [...waiters]) wake();
				},
			},
			emit,
			onError,
		);
	});
	return (n: number, timeoutMs = 10_000) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("日志流的队列没有处理完")), timeoutMs);
			const check = () => {
				if (done < n) return;
				clearTimeout(timer);
				waiters.delete(check);
				resolve();
			};
			waiters.add(check);
			check();
		});
}
