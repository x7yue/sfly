import type { HandshakeTimers } from "./handshake-request.js";

/**
 * 很多来源同时被拒绝时的汇总：按原因只数条数，一个时间段只写一行，不按来源分键（来源多的时候按来源限频的行数也会跟着变多）。
 *
 * 第一次计数时挂一个不阻止进程退出的定时器，到点把这段时间各原因的条数交给 `write` 并清零；关闭时把没写的也收尾写出。
 */
class RefusalSummary<Reason extends string> {
	readonly #counts = new Map<Reason, number>();
	#handle: unknown;
	#armed = false;

	constructor(
		private readonly windowMs: number,
		private readonly timers: HandshakeTimers,
		private readonly write: (counts: ReadonlyMap<Reason, number>) => void,
	) {}

	/** 记一条。 */
	count(reason: Reason): void {
		this.#counts.set(reason, (this.#counts.get(reason) ?? 0) + 1);
		if (this.#armed) return;
		this.#armed = true;
		this.#handle = this.timers.set(() => {
			this.#armed = false;
			this.#flush();
		}, this.windowMs);
	}

	/** 把还没写的写出来（没有就什么也不写），之后不再有定时器。 */
	close(): void {
		if (this.#armed) {
			this.#armed = false;
			this.timers.clear(this.#handle);
		}
		this.#flush();
	}

	#flush(): void {
		if (this.#counts.size === 0) return;
		const counts = new Map(this.#counts);
		this.#counts.clear();
		this.write(counts);
	}
}

/** 汇总写的两种拒绝原因。 */
type SummarizedRefusal = "too_many_connections" | "too_many_unauthenticated";

/** 汇总的时间段。 */
const CONNECTION_REFUSAL_MS = 10_000;

/**
 * 总连接数满、总的没握手的连接数满这两种拒绝的汇总日志：每个时间段一行，只带各原因的条数。
 * `take` 记下这两种原因并返回 true；别的原因返回 false，由调用方按来源限频写。
 */
export function connectionRefusalLog(
	timers: HandshakeTimers | undefined,
	log: (line: string) => void,
): { take: (reason: string) => reason is SummarizedRefusal; close: () => void } {
	const parts = [
		["too_many_connections", "Agent 网关的连接数已到上限"],
		["too_many_unauthenticated", "还没完成握手的连接太多"],
	] as const;
	const summarized = (reason: string): reason is SummarizedRefusal =>
		parts.some(([r]) => r === reason);
	const summary = new RefusalSummary<SummarizedRefusal>(
		CONNECTION_REFUSAL_MS,
		timers ?? {
			// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
			set: (callback, ms) => setTimeout(callback, ms).unref(),
			clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
		},
		(counts) => {
			const text = parts
				.flatMap(([reason, what]) => {
					const n = counts.get(reason);
					return n === undefined ? [] : [`${what} ${n} 条`];
				})
				.join("；");
			log(`sfly: 最近 ${CONNECTION_REFUSAL_MS / 1000} 秒内被拒绝的新连接：${text}`);
		},
	);
	return {
		take: (reason): reason is SummarizedRefusal => {
			if (!summarized(reason)) return false;
			summary.count(reason);
			return true;
		},
		close: () => summary.close(),
	};
}
