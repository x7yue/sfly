import type { KeepaliveClock, TimingSource } from "../../src/gateway/probe-timing.js";

/**
 * 手动推进的探测时钟：`jumpTo(t)` 把时间直接拨到 t，再按先后触发所有到期的定时器——到期的定时器是「晚」触发的，
 * 像进程过了一段时间之后才处理它们；`advance(ms)` 一步步走，每个定时器恰在它的时刻触发。
 */
export class ManualKeepaliveClock implements KeepaliveClock {
	#now = 0;
	#next = 1;
	readonly #timers = new Map<number, { at: number; callback: () => void }>();

	now(): number {
		return this.#now;
	}

	set(callback: () => void, ms: number): unknown {
		const id = this.#next++;
		this.#timers.set(id, { at: this.#now + ms, callback });
		return id;
	}

	clear(handle: unknown): void {
		this.#timers.delete(handle as number);
	}

	/** 还没触发、也没有被清掉的定时器个数。 */
	get pending(): number {
		return this.#timers.size;
	}

	/** 走 `ms` 毫秒：定时器恰在到期的时刻触发（回调里新设的、也在这段时间内到期的，同样触发）。 */
	advance(ms: number): void {
		const end = this.#now + ms;
		for (;;) {
			const due = [...this.#timers.entries()]
				.filter(([, timer]) => timer.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (due === undefined) break;
			this.#timers.delete(due[0]);
			this.#now = Math.max(this.#now, due[1].at);
			due[1].callback();
		}
		this.#now = end;
	}

	/** 把时间拨到 `time`，然后触发所有已经到期的定时器（它们是晚触发的：回调里 `now()` 就是 `time`）。 */
	jumpTo(time: number): void {
		this.#now = time;
		for (;;) {
			const due = [...this.#timers.entries()]
				.filter(([, timer]) => timer.at <= time)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (due === undefined) return;
			this.#timers.delete(due[0]);
			due[1].callback();
		}
	}
}

/** 脚本给定的没有被及时处理的时间段：剩下的时间 = 经过的时间 − 和这些时间段重叠的部分。 */
export class ScriptedTiming implements TimingSource {
	readonly #gaps: Array<[number, number]>;

	constructor(gaps: Array<[number, number]> = []) {
		this.#gaps = gaps;
	}

	awakeMs(from: number, to: number): number {
		let lost = 0;
		for (const [start, end] of this.#gaps) {
			lost += Math.max(0, Math.min(end, to) - Math.max(start, from));
		}
		return Math.max(0, to - from - lost);
	}
}

/** 假的 HTTP/2 会话：记下 PING 的回调，销毁时像真的一样触发 `close`。 */
export class FakeSession {
	readonly pings: Array<(error: Error | null) => void> = [];
	destroyed = false;
	/** `ping` 的返回值；false 表示会话正在关闭。 */
	accepts = true;
	/** `ping` 抛错（会话已经不能发 PING）。 */
	throws = false;
	readonly #closeListeners: Array<() => void> = [];

	ping(callback: (error: Error | null) => void): boolean {
		if (this.throws) throw new Error("session is closing");
		if (!this.accepts) return false;
		this.pings.push(callback);
		return true;
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.emitClose();
	}

	once(_event: "close", listener: () => void): this {
		this.#closeListeners.push(listener);
		return this;
	}

	emitClose(): void {
		for (const listener of this.#closeListeners.splice(0)) listener();
	}

	/** 第 `index` 次 PING 的应答到了。 */
	ack(index: number, error: Error | null = null): void {
		this.pings[index]?.(error);
	}
}
