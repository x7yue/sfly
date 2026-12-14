// 处理 Agent 握手请求。
import { AuthBorrowGate } from "../db/auth-gate.js";
import { DEFAULT_AUTH_WAITS } from "../db/auth-transaction.js";
import { DB_POOL_MAX } from "../db/database.js";
import { CONNECTION_SMALL_MESSAGE_BYTES } from "./connection-budget.js";

export const AUTH_POOL_MARGIN = 6;

export const DEFAULT_AUTH_SLOTS = {
	slots: 4,
	reservedSmall: 2,
	authWindowMs: 1000,
} as const;

export const authHoldMaxMs = (
	authWindowMs: number = DEFAULT_AUTH_SLOTS.authWindowMs,
	waits: { borrowMs: number; statementMs: number; epsilonMs: number } = DEFAULT_AUTH_WAITS,
): number => authWindowMs + Math.max(waits.borrowMs, waits.statementMs) + waits.epsilonMs;

export interface AuthSlotTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export type AuthSlotRefusal = "expired" | "cancelled";

class AuthSlotError extends Error {
	constructor(readonly reason: AuthSlotRefusal) {
		super(reason);
		this.name = "AuthSlotError";
	}
}

export interface AuthGrant {
	readonly deadlineAt: number;
	readonly source: string;
	readonly large: boolean;
	release(): void;
}

export interface SlotRequest {
	readonly granted: Promise<AuthGrant>;
	cancel(): void;
}

export interface AuthSlotsOptions {
	slots?: number;
	reservedSmall?: number;
	authWindowMs?: number;
	smallMessageBytes?: number;
	now?: () => number;
	timers?: AuthSlotTimers | undefined;
}

interface Waiter {
	readonly source: string;
	readonly large: boolean;
	readonly deadlineAt: number;
	readonly resolve: (grant: AuthGrant) => void;
	readonly reject: (error: AuthSlotError) => void;
	timer: unknown;
}

interface SourceQueue {
	waiters: Waiter[];
	turn: number;
}

const defaultTimers: AuthSlotTimers = {
	// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
	set: (callback, ms) => setTimeout(callback, ms).unref(),
	clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class AuthSlots {
	readonly slots: number;
	readonly reservedSmall: number;
	readonly authWindowMs: number;
	readonly gate: AuthBorrowGate;
	readonly #smallMessageBytes: number;
	readonly #now: () => number;
	readonly #timers: AuthSlotTimers;
	readonly #queues = new Map<string, SourceQueue>();
	readonly #held = new Map<string, number>();
	#inUse = 0;
	#inUseLarge = 0;
	#turn = 0;

	constructor(options: AuthSlotsOptions = {}) {
		this.slots = options.slots ?? DEFAULT_AUTH_SLOTS.slots;
		this.reservedSmall = options.reservedSmall ?? DEFAULT_AUTH_SLOTS.reservedSmall;
		this.authWindowMs = options.authWindowMs ?? DEFAULT_AUTH_SLOTS.authWindowMs;
		this.#smallMessageBytes = options.smallMessageBytes ?? CONNECTION_SMALL_MESSAGE_BYTES;
		this.#now = options.now ?? (() => performance.now());
		this.#timers = options.timers ?? defaultTimers;
		if (!Number.isSafeInteger(this.slots) || this.slots < 1) throw new RangeError("invalid slots");
		if (
			!Number.isSafeInteger(this.reservedSmall) ||
			this.reservedSmall < 0 ||
			this.reservedSmall >= this.slots
		) {
			throw new RangeError("invalid reserved slots");
		}
		if (this.slots > DB_POOL_MAX - AUTH_POOL_MARGIN) throw new RangeError("too many slots");
		this.gate = new AuthBorrowGate(this.slots);
	}

	get inUse(): number {
		return this.#inUse;
	}

	get inUseLarge(): number {
		return this.#inUseLarge;
	}

	/** 控制面太忙：新的握手立刻得到繁忙的回应，不排队。 */
	get busy(): boolean {
		return this.gate.busy;
	}

	get largeLimit(): number {
		return this.slots - this.reservedSmall;
	}

	get waiting(): number {
		let total = 0;
		for (const queue of this.#queues.values()) total += queue.waiters.length;
		return total;
	}

	waitingFor(source: string): number {
		return this.#queues.get(source)?.waiters.length ?? 0;
	}

	held(source: string): number {
		return this.#held.get(source) ?? 0;
	}

	request(request: { source: string; size: number; deadlineAt: number }): SlotRequest {
		const { source, size, deadlineAt } = request;
		if (!Number.isFinite(size) || size < 0) throw new RangeError("invalid size");
		const large = size > this.#smallMessageBytes;
		let waiter: Waiter | undefined;
		const granted = new Promise<AuthGrant>((resolve, reject) => {
			waiter = { source, large, deadlineAt, resolve, reject, timer: undefined };
		});
		granted.catch(() => {});
		const entry = waiter as Waiter;
		if (deadlineAt <= this.#now()) {
			entry.reject(new AuthSlotError("expired"));
			return { granted, cancel: () => {} };
		}
		let queue = this.#queues.get(source);
		if (queue === undefined) {
			queue = { waiters: [], turn: ++this.#turn };
			this.#queues.set(source, queue);
		}
		queue.waiters.push(entry);
		entry.timer = this.#timers.set(
			() => this.#remove(entry, "expired"),
			Math.max(0, deadlineAt - this.#now()),
		);
		this.#pump();
		return { granted, cancel: () => this.#remove(entry, "cancelled") };
	}

	#remove(entry: Waiter, reason: AuthSlotRefusal): void {
		if (!this.#detach(entry, reason)) return;
		this.#pump();
	}

	#detach(entry: Waiter, reason: AuthSlotRefusal): boolean {
		const queue = this.#queues.get(entry.source);
		const index = queue === undefined ? -1 : queue.waiters.indexOf(entry);
		if (queue === undefined || index < 0) return false;
		queue.waiters.splice(index, 1);
		if (queue.waiters.length === 0) this.#queues.delete(entry.source);
		this.#timers.clear(entry.timer);
		entry.reject(new AuthSlotError(reason));
		return true;
	}

	#eligible(waiter: Waiter): boolean {
		return !waiter.large || this.#inUseLarge < this.slots - this.reservedSmall;
	}

	#pick(): Waiter | undefined {
		let best: Waiter | undefined;
		let bestHeld = 0;
		let bestTurn = 0;
		for (const [source, queue] of this.#queues) {
			const candidate = queue.waiters.find((waiter) => this.#eligible(waiter));
			if (candidate === undefined) continue;
			const held = this.#held.get(source) ?? 0;
			if (best === undefined || held < bestHeld || (held === bestHeld && queue.turn < bestTurn)) {
				best = candidate;
				bestHeld = held;
				bestTurn = queue.turn;
			}
		}
		return best;
	}

	#pump(): void {
		while (this.#inUse < this.slots) {
			const next = this.#pick();
			if (next === undefined) return;
			if (next.deadlineAt <= this.#now()) {
				this.#detach(next, "expired");
				continue;
			}
			this.#grant(next);
		}
	}

	#grant(entry: Waiter): void {
		const queue = this.#queues.get(entry.source) as SourceQueue;
		queue.waiters.splice(queue.waiters.indexOf(entry), 1);
		if (queue.waiters.length === 0) this.#queues.delete(entry.source);
		else queue.turn = ++this.#turn;
		this.#timers.clear(entry.timer);
		this.#inUse += 1;
		if (entry.large) this.#inUseLarge += 1;
		this.#held.set(entry.source, (this.#held.get(entry.source) ?? 0) + 1);
		let released = false;
		const grant: AuthGrant = {
			deadlineAt: Math.min(this.#now() + this.authWindowMs, entry.deadlineAt),
			source: entry.source,
			large: entry.large,
			release: () => {
				if (released) return;
				released = true;
				this.#inUse -= 1;
				if (entry.large) this.#inUseLarge -= 1;
				const rest = (this.#held.get(entry.source) ?? 0) - 1;
				if (rest > 0) this.#held.set(entry.source, rest);
				else this.#held.delete(entry.source);
				this.#pump();
			},
		};
		entry.resolve(grant);
	}
}
