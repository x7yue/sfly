import type { AuthGrant, AuthSlotTimers } from "../../src/gateway/auth-slots.js";

interface Pending {
	id: number;
	at: number;
	callback: () => void;
}

export class SlotClock {
	#now = 0;
	#next = 0;
	#pending = new Map<number, Pending>();

	readonly now = (): number => this.#now;

	readonly timers: AuthSlotTimers = {
		set: (callback, ms) => {
			const id = this.#next++;
			this.#pending.set(id, { id, at: this.#now + ms, callback });
			return id;
		},
		clear: (handle) => {
			this.#pending.delete(handle as number);
		},
	};

	get timerCount(): number {
		return this.#pending.size;
	}

	get nextAt(): number | undefined {
		let next: number | undefined;
		for (const entry of this.#pending.values())
			if (next === undefined || entry.at < next) next = entry.at;
		return next;
	}

	advance(ms: number): void {
		this.advanceTo(this.#now + ms);
	}

	advanceTo(target: number): void {
		for (;;) {
			let due: Pending | undefined;
			for (const entry of this.#pending.values()) {
				if (
					entry.at <= target &&
					(due === undefined || entry.at < due.at || (entry.at === due.at && entry.id < due.id))
				) {
					due = entry;
				}
			}
			if (due === undefined) break;
			this.#pending.delete(due.id);
			this.#now = Math.max(this.#now, due.at);
			due.callback();
		}
		this.#now = target;
	}

	jump(target: number): void {
		this.#now = target;
	}
}

export const settle = async (): Promise<void> => {
	for (let i = 0; i < 4; i++) await Promise.resolve();
};

export type Outcome = "pending" | "granted" | "expired" | "cancelled";

export interface Watched {
	outcome: Outcome;
	grant?: AuthGrant;
}

export const watch = (promise: Promise<AuthGrant>): Watched => {
	const state: Watched = { outcome: "pending" };
	promise.then(
		(grant) => {
			state.outcome = "granted";
			state.grant = grant;
		},
		(error: { reason?: string }) => {
			state.outcome = error.reason === "cancelled" ? "cancelled" : "expired";
		},
	);
	return state;
};
