// 把 Agent 上报的安装状态写进数据库。
import { createHash } from "node:crypto";
import type { InstallStatus } from "@sfly/proto";
import type { DevPackageInfo, InstallProgress } from "../db/schema.js";
import { limitOf, PACKAGE_TEXT_BUDGET, quotaOf } from "../gateway/field-quota.js";

export function devPackageInfo(p: { name: string; source: string; metadataJson: string }) {
	let metadata: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse(p.metadataJson);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			metadata = parsed as Record<string, unknown>;
		}
	} catch {
		// 保持 null
	}
	return { name: p.name, source: p.source, metadata } satisfies DevPackageInfo;
}

export const INSTALL_STATUS_MIN_INTERVAL_MS = 1000;

export interface InstallStatusTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const KIB = 1024;
const MIB = 1024 * KIB;
const U32 = 4;

export const PER_MESSAGE_OVERHEAD = 8 * KIB;

const STATES = [
	"installing",
	"installed",
	"failed",
] as const satisfies readonly InstallProgress["state"][];

const INSTALL_TEXT_BYTES =
	quotaOf("InstallStatus.package") +
	quotaOf("InstallStatus.version") +
	quotaOf("InstallStatus.task_id");

const MAX_ENCODED =
	2 * U32 +
	1 +
	3 * U32 +
	INSTALL_TEXT_BYTES +
	PACKAGE_TEXT_BUDGET +
	U32 *
		(2 * limitOf("InstallStatus.installed_packages") + 3 * limitOf("InstallStatus.dev_packages"));

export const MAX_STATUS_COST = MAX_ENCODED + PER_MESSAGE_OVERHEAD;

export const INSTALL_STATUS_PENDING_BUDGET_BYTES = 64 * MIB;

export interface PendingStatus<K> {
	payload: Buffer;
	digest: Buffer;
	conn: K;
	cost: number;
}

interface Ticket {
	cost: number;
	grant(): void;
	cancel(): void;
}

interface Slot<K> {
	owner: K;
	timer: unknown;
	pending: PendingStatus<K> | undefined;
	writing: PendingStatus<K> | undefined;
	written: Buffer | undefined;
	ticket: Ticket | undefined;
	gone: boolean;
}

interface Settle {
	resolve(): void;
	reject(error: unknown): void;
}

interface Job<K> {
	slot: Slot<K>;
	pending: PendingStatus<K>;
	settle: Settle | undefined;
}

export interface InstallStatusWriterOptions<K> {
	write(owner: K, patch: string, install: InstallProgress): Promise<boolean>;
	/**
	 * 这条连接上的 InstallStatus 要不要把开发包清单写进记录（#1215）。新方案的 Agent 改由 DevPackages 单独上报，
	 * 安装状态里的清单是空的；照旧写会把「未知」写成「已知为空」。默认写（旧 Agent 仍然靠它实时更新）。
	 */
	devPackages?(owner: K): boolean;
	timers?: InstallStatusTimers;
	budgetBytes?: number;
	allocate?: (bytes: number) => Buffer;
	onError?: (error: unknown) => void;
}

function encodedBytes(status: InstallStatus): number {
	let bytes = 2 * U32 + 1 + 3 * U32;
	bytes +=
		Buffer.byteLength(status.package) +
		Buffer.byteLength(status.version) +
		Buffer.byteLength(status.taskId);
	for (const p of status.installedPackages) {
		bytes += 2 * U32 + Buffer.byteLength(p.name) + Buffer.byteLength(p.version);
	}
	for (const p of status.devPackages) {
		bytes +=
			3 * U32 +
			Buffer.byteLength(p.name) +
			Buffer.byteLength(p.source) +
			Buffer.byteLength(p.metadataJson);
	}
	return bytes;
}

function encode(
	status: InstallStatus,
	state: InstallProgress["state"],
	bytes: number,
	allocate: (bytes: number) => Buffer,
): Buffer {
	const out = allocate(bytes);
	let at = 0;
	const text = (s: string) => {
		const n = Buffer.byteLength(s);
		out.writeUInt32LE(n, at);
		at += U32;
		at += out.write(s, at, n, "utf8");
	};
	out.writeUInt32LE(status.installedPackages.length, at);
	at += U32;
	out.writeUInt32LE(status.devPackages.length, at);
	at += U32;
	for (const p of status.installedPackages) {
		text(p.name);
		text(p.version);
	}
	for (const p of status.devPackages) {
		text(p.name);
		text(p.source);
		text(p.metadataJson);
	}
	out.writeUInt8(STATES.indexOf(state), at);
	at += 1;
	text(status.package);
	text(status.version);
	text(status.taskId);
	if (at !== bytes) throw new Error("安装状态没有完整记下");
	return out;
}

function patchOf(
	payload: Buffer,
	withDevPackages: boolean,
): { patch: string; install: InstallProgress } {
	let at = 0;
	const u32 = () => {
		const n = payload.readUInt32LE(at);
		at += U32;
		return n;
	};
	const text = () => {
		const n = u32();
		const s = payload.toString("utf8", at, at + n);
		at += n;
		return s;
	};
	const installed = u32();
	const dev = u32();
	const parts = ['{"installed_packages":['];
	for (let i = 0; i < installed; i++) {
		const name = text();
		const version = text();
		parts.push(`${i > 0 ? "," : ""}${JSON.stringify({ name, version })}`);
	}
	parts.push("]");
	// 开发包清单照样读完（它按顺序排在已安装包之后），只是新方案（#1215）不写进记录：清单由 DevPackages 管。
	const devEntries: string[] = [];
	for (let i = 0; i < dev; i++) {
		const name = text();
		const source = text();
		const metadataJson = text();
		devEntries.push(JSON.stringify(devPackageInfo({ name, source, metadataJson })));
	}
	if (withDevPackages) parts.push(`,"dev_packages":[${devEntries.join(",")}]`);
	const state = STATES[payload.readUInt8(at)] ?? "failed";
	at += 1;
	const install: InstallProgress = { package: text(), version: text(), state, task_id: text() };
	parts.push(`,"install":${JSON.stringify(install)}}`);
	return { patch: parts.join(""), install };
}

function windowTimer<K>(
	timers: InstallStatusTimers,
	ended: (slot: Slot<K>) => void,
	slot: Slot<K>,
): unknown {
	return timers.set(() => ended(slot), INSTALL_STATUS_MIN_INTERVAL_MS);
}

export class InstallStatusWriter<K extends object> {
	readonly #options: InstallStatusWriterOptions<K>;
	readonly #timers: InstallStatusTimers;
	readonly #allocate: (bytes: number) => Buffer;
	readonly #budget: number;
	#free: number;
	#peak = 0;
	#draining = false;
	#closed = false;
	readonly #tickets: Ticket[] = [];
	readonly #slots = new Map<K, Slot<K>>();
	readonly #queue: Job<K>[] = [];
	#current: Job<K> | undefined;
	#working = false;

	constructor(options: InstallStatusWriterOptions<K>) {
		this.#options = options;
		this.#budget = options.budgetBytes ?? INSTALL_STATUS_PENDING_BUDGET_BYTES;
		if (this.#budget < MAX_STATUS_COST) throw new Error("安装状态的写入设置不合理");
		this.#free = this.#budget;
		this.#allocate = options.allocate ?? ((bytes) => Buffer.allocUnsafeSlow(bytes));
		this.#timers = options.timers ?? {
			// biome-ignore lint/plugin/clock-seam: 这个对象就是给测试换掉计时器的接缝，默认值只能是真实的计时器
			set: (callback, ms) => setTimeout(callback, ms).unref(),
			clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
		};
	}

	stats(): { retainedBytes: number; peakRetainedBytes: number; waiting: number; queued: number } {
		return {
			retainedBytes: this.#budget - this.#free,
			peakRetainedBytes: this.#peak,
			waiting: this.#tickets.length,
			queued: this.#queue.length + (this.#current === undefined ? 0 : 1),
		};
	}

	retained(): PendingStatus<K>[] {
		const held: PendingStatus<K>[] = [];
		for (const slot of this.#slots.values()) if (slot.pending) held.push(slot.pending);
		if (this.#current) held.push(this.#current.pending);
		for (const job of this.#queue) held.push(job.pending);
		return held;
	}

	submit(owner: K, status: InstallStatus, state: InstallProgress["state"]): Promise<void> {
		if (this.#closed) return Promise.resolve();
		let slot = this.#slots.get(owner);
		if (slot === undefined) {
			slot = {
				owner,
				timer: undefined,
				pending: undefined,
				writing: undefined,
				written: undefined,
				ticket: undefined,
				gone: false,
			};
			this.#slots.set(owner, slot);
		}
		const own = slot;
		this.#withdraw(own);
		if (own.pending) {
			this.#release(own.pending.cost);
			own.pending = undefined;
		}
		const bytes = encodedBytes(status);
		const upper = bytes + PER_MESSAGE_OVERHEAD;
		if (upper > MAX_STATUS_COST) return Promise.reject(new Error("安装状态太大，没有记下"));
		return new Promise<void>((resolve, reject) => {
			const ticket: Ticket = {
				cost: upper,
				grant: () => {
					own.ticket = undefined;
					let pending: PendingStatus<K>;
					try {
						const payload = encode(status, state, bytes, this.#allocate);
						const digest = createHash("sha256").update(payload).digest();
						pending = {
							payload,
							digest,
							conn: owner,
							cost: payload.buffer.byteLength + PER_MESSAGE_OVERHEAD,
						};
					} catch (error) {
						this.#release(upper);
						reject(error);
						return;
					}
					this.#adjust(upper, pending.cost);
					this.#arrive(own, pending, { resolve, reject });
				},
				cancel: () => {
					own.ticket = undefined;
					resolve();
				},
			};
			own.ticket = ticket;
			this.#reserve(ticket);
		});
	}

	forget(owner: K): void {
		const slot = this.#slots.get(owner);
		if (slot === undefined) return;
		this.#slots.delete(owner);
		slot.gone = true;
		if (slot.timer !== undefined) {
			this.#timers.clear(slot.timer);
			slot.timer = undefined;
		}
		const ticket = slot.ticket;
		slot.ticket = undefined;
		if (ticket !== undefined) {
			const at = this.#tickets.indexOf(ticket);
			if (at >= 0) this.#tickets.splice(at, 1);
		}
		let freed = slot.pending?.cost ?? 0;
		slot.pending = undefined;
		const queued = this.#queue.findIndex((job) => job.slot === slot);
		const [job] = queued >= 0 ? this.#queue.splice(queued, 1) : [];
		if (job !== undefined) {
			slot.writing = undefined;
			freed += job.pending.cost;
		}
		this.#free += freed;
		queueMicrotask(() => this.#forgotten(ticket, job));
	}

	#forgotten(ticket: Ticket | undefined, job: Job<K> | undefined): void {
		ticket?.cancel();
		job?.settle?.resolve();
		this.#drain();
	}

	close(): void {
		this.#closed = true;
		for (const owner of [...this.#slots.keys()]) this.forget(owner);
	}

	#withdraw(slot: Slot<K>): void {
		const ticket = slot.ticket;
		if (ticket === undefined) return;
		const at = this.#tickets.indexOf(ticket);
		if (at >= 0) this.#tickets.splice(at, 1);
		ticket.cancel();
		this.#drain();
	}

	#reserve(ticket: Ticket): void {
		this.#tickets.push(ticket);
		this.#drain();
	}

	#release(cost: number): void {
		this.#free += cost;
		this.#drain();
	}

	#adjust(reserved: number, cost: number): void {
		this.#free += reserved - cost;
		this.#peak = Math.max(this.#peak, this.#budget - this.#free);
		this.#drain();
	}

	#drain(): void {
		if (this.#draining) return;
		this.#draining = true;
		try {
			for (let head = this.#tickets[0]; head && head.cost <= this.#free; head = this.#tickets[0]) {
				this.#tickets.shift();
				this.#free -= head.cost;
				this.#peak = Math.max(this.#peak, this.#budget - this.#free);
				head.grant();
			}
		} finally {
			this.#draining = false;
		}
	}

	#arrive(slot: Slot<K>, pending: PendingStatus<K>, settle: Settle): void {
		if (slot.gone) {
			this.#release(pending.cost);
			settle.resolve();
		} else if (slot.timer !== undefined || slot.writing !== undefined) {
			slot.pending = pending;
			settle.resolve();
		} else if (slot.written?.equals(pending.digest)) {
			this.#release(pending.cost);
			settle.resolve();
		} else {
			this.#start(slot, pending, settle);
		}
	}

	readonly #windowEnded = (slot: Slot<K>): void => {
		slot.timer = undefined;
		this.#advance(slot);
	};

	#advance(slot: Slot<K>): void {
		if (slot.gone || slot.timer !== undefined || slot.writing !== undefined) return;
		const pending = slot.pending;
		if (pending === undefined) return;
		slot.pending = undefined;
		if (slot.written?.equals(pending.digest)) {
			this.#release(pending.cost);
			return;
		}
		this.#start(slot, pending, undefined);
	}

	#start(slot: Slot<K>, pending: PendingStatus<K>, settle: Settle | undefined): void {
		slot.timer = windowTimer(this.#timers, this.#windowEnded, slot);
		slot.writing = pending;
		this.#queue.push({ slot, pending, settle });
		if (!this.#working) void this.#work();
	}

	async #work(): Promise<void> {
		this.#working = true;
		try {
			for (let job = this.#queue.shift(); job; job = this.#queue.shift()) {
				this.#current = job;
				await this.#write(job);
			}
		} finally {
			this.#working = false;
		}
	}

	async #write(job: Job<K>): Promise<void> {
		const { slot, pending, settle } = job;
		let failure: { error: unknown } | undefined;
		let wrote = false;
		try {
			if (!slot.gone) {
				const { patch, install } = patchOf(
					pending.payload,
					this.#options.devPackages?.(slot.owner) ?? true,
				);
				wrote = await this.#options.write(slot.owner, patch, install);
			}
		} catch (error) {
			failure = { error };
		}
		if (this.#current === job) this.#current = undefined;
		if (slot.writing === pending) slot.writing = undefined;
		if (wrote) slot.written = pending.digest;
		this.#release(pending.cost);
		if (failure === undefined) settle?.resolve();
		else if (settle) settle.reject(failure.error);
		else this.#options.onError?.(failure.error);
		this.#advance(slot);
	}
}
