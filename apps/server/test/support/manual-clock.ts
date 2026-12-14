import type { Clock, ClockTimer } from "../../src/clock.js";

interface ManualClockOptions {
	/**
	 * 定时器用真实的还是虚拟的。默认 `real`：时间只在 set/advance 时变化，定时器照常按真实时间触发，
	 * 现有测试的行为不变。要「推进时钟让到期的事做完」的测试传 `virtual`（#419）。
	 */
	timers?: "real" | "virtual";
}

interface VirtualTimer {
	id: number;
	/** 下一次触发的时刻（毫秒时间戳）。 */
	at: number;
	/** 周期定时器的间隔；一次性的为 undefined。 */
	every: number | undefined;
	callback: () => unknown;
}

/**
 * 手动推进的时钟：测试里替代系统时钟。读时间和安排定时器都经过它（#419）。
 *
 * `timers: "virtual"` 时定时器只在 `advance` 里触发：`await clock.advance(ms)` 返回时，
 * 这段时间里到期的事（扫描、超时处理、它们触发的数据库写入）都做完了——每个到期回调返回的 Promise 都等过。
 * 周期定时器在一个推进窗口里只在最后一个到期时刻跑一次：扫描都是看当前状态，跑中间那些次的结果一样，
 * 不这么做「推进两天」会把 20 毫秒一次的扫描跑上百万次。
 *
 * 到期回调不能反过来等另一个定时器触发（扫描、投递都不是这么写的）；那样两边会互相等。
 * 某个回调抛错时，`advance` 就停在那一步：到这之前的定时器跑过、后面的没跑，时钟停在那一步的时刻，不回溯。
 */
export class ManualClock implements Clock {
	#now: number;
	#virtual: boolean;
	#timers = new Map<number, VirtualTimer>();
	#nextId = 1;

	constructor(start: Date | string = "2026-01-01T00:00:00.000Z", options: ManualClockOptions = {}) {
		this.#now = new Date(start).getTime();
		this.#virtual = options.timers === "virtual";
	}

	now(): Date {
		return new Date(this.#now);
	}

	/** 直接把时间设到某一刻；不跑到期的事（虚拟定时器下要它们做完用 {@link advance}）。 */
	set(time: Date | string): void {
		this.#now = new Date(time).getTime();
	}

	/**
	 * 往前推进 `ms`。虚拟定时器下等这段时间里到期的事做完再返回；真实的定时器下只改时间。
	 */
	async advance(ms: number): Promise<void> {
		if (!this.#virtual) {
			this.#now += ms;
			return;
		}
		const target = this.#now + ms;
		for (;;) {
			const next = this.#earliest(target);
			if (!next) break;
			if (next.at > this.#now) this.#now = next.at;
			if (next.every === undefined) {
				this.#timers.delete(next.id);
				await next.callback();
				continue;
			}
			// 周期定时器：到下一个别的事之前没有别的定时器要按顺序处理，直接跑到窗口里最后一次到期。
			const limit = this.#limitBefore(next, target);
			const last = next.at + Math.floor((limit - next.at) / next.every) * next.every;
			this.#now = Math.max(last, this.#now);
			next.at = this.#now + next.every;
			await next.callback();
		}
		this.#now = target;
	}

	setTimeout(callback: () => unknown, ms: number): ClockTimer {
		return this.#schedule(callback, ms, undefined);
	}

	setInterval(callback: () => unknown, ms: number): ClockTimer {
		return this.#schedule(callback, ms, Math.max(1, ms));
	}

	#schedule(callback: () => unknown, ms: number, every: number | undefined): ClockTimer {
		if (!this.#virtual) {
			const timer = every === undefined ? setTimeout(callback, ms) : setInterval(callback, every);
			return {
				clear: () => clearTimeout(timer),
				unref: () => timer.unref(),
			};
		}
		const id = this.#nextId++;
		this.#timers.set(id, { id, at: this.#now + Math.max(0, ms), every, callback });
		return {
			clear: () => {
				this.#timers.delete(id);
			},
			unref: () => {},
		};
	}

	/** 最早到期（不晚于 `target`）的定时器；同一时刻按登记顺序。 */
	#earliest(target: number): VirtualTimer | undefined {
		let found: VirtualTimer | undefined;
		for (const timer of this.#timers.values()) {
			if (timer.at > target) continue;
			if (!found || timer.at < found.at || (timer.at === found.at && timer.id < found.id)) {
				found = timer;
			}
		}
		return found;
	}

	/**
	 * 周期定时器这次最多跑到哪一刻：`target`，或者下一个（不早于它的）别的定时器的到期时刻，取早的那个。
	 * 同一时刻到期的别的周期定时器不算：它们和这一个在同一轮里各跑一次（都在这一轮的最后），不用一步一停。
	 * 中间没有别的事，跑一次就够。
	 */
	#limitBefore(timer: VirtualTimer, target: number): number {
		let limit = target;
		for (const other of this.#timers.values()) {
			if (other.id === timer.id) continue;
			if (other.every !== undefined && other.at === timer.at) continue;
			if (other.at >= timer.at && other.at < limit) limit = other.at;
		}
		return limit;
	}
}
