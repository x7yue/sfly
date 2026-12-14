// 处理握手认证时借用数据库连接。

export interface GateTicket {
	settle(): void;
}

export interface Orphan {
	pid: number;
	destroyedAt: number;
	/** 连接的标识，核对时用；登记时没取到就是 undefined。 */
	started?: string;
}

export interface DbTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export const REAL_DB_TIMERS: DbTimers = {
	// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
	set: (callback, ms) => setTimeout(callback, ms),
	clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class AuthBorrowGate {
	outstanding = 0;
	readonly #orphans = new Map<number, Orphan>();
	readonly #watchers = new Set<() => void>();

	constructor(readonly max: number) {}

	get orphans(): number {
		return this.#orphans.size;
	}

	get busy(): boolean {
		return this.outstanding + this.orphans >= this.max;
	}

	place(): GateTicket | undefined {
		if (this.busy) return undefined;
		this.outstanding += 1;
		let settled = false;
		return {
			settle: () => {
				if (settled) return;
				settled = true;
				this.outstanding -= 1;
			},
		};
	}

	addOrphan(pid: number, destroyedAt: number, started?: string): void {
		this.#orphans.set(pid, { pid, destroyedAt, ...(started === undefined ? {} : { started }) });
		for (const watcher of this.#watchers) watcher();
	}

	orphanList(): Orphan[] {
		return [...this.#orphans.values()];
	}

	/** 移除这一条登记。 */
	removeOrphan(orphan: Orphan): boolean {
		if (this.#orphans.get(orphan.pid) !== orphan) return false;
		return this.#orphans.delete(orphan.pid);
	}

	watch(watcher: () => void): () => void {
		this.#watchers.add(watcher);
		return () => this.#watchers.delete(watcher);
	}
}
