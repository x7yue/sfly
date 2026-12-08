// Agent 上报的安装状态写进数据库之前的处理。
import { create } from "@bufbuild/protobuf";
import { AgentMessageSchema, type InstallStatus } from "@sfly/proto";
import { describe, expect, it } from "vitest";
import {
	INSTALL_STATUS_PENDING_BUDGET_BYTES,
	InstallStatusWriter,
	type InstallStatusWriterOptions,
	MAX_STATUS_COST,
	PER_MESSAGE_OVERHEAD,
	type PendingStatus,
} from "../src/agents/install-status-writer.js";
import { storable } from "../src/gateway/storable.js";

type Owner = { id: number };

function manualTimers() {
	const pending: Array<{ callback: () => void; cleared: boolean; fired: boolean }> = [];
	return {
		pending,
		set(callback: () => void) {
			const entry = { callback, cleared: false, fired: false };
			pending.push(entry);
			return entry;
		},
		clear(handle: unknown) {
			(handle as { cleared: boolean }).cleared = true;
		},
		fireAll() {
			let fired = 0;
			for (const entry of [...pending]) {
				if (entry.cleared || entry.fired) continue;
				entry.fired = true;
				fired++;
				entry.callback();
			}
			return fired;
		},
		live() {
			return pending.filter((e) => !e.cleared && !e.fired).length;
		},
	};
}

function harness(options: Partial<InstallStatusWriterOptions<Owner>> = {}) {
	const timers = manualTimers();
	const writes: Array<{ owner: Owner; version: string }> = [];
	let gate: Promise<void> = Promise.resolve();
	const allocated: number[] = [];
	const writer = new InstallStatusWriter<Owner>({
		write: async (owner, _patch, install) => {
			await gate;
			writes.push({ owner, version: install.version });
			return true;
		},
		timers,
		allocate: (bytes) => {
			allocated.push(bytes);
			return Buffer.allocUnsafeSlow(bytes);
		},
		...options,
	});
	return {
		writer,
		timers,
		writes,
		allocated,
		hold() {
			let open = () => {};
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			return () => {
				gate = Promise.resolve();
				open();
			};
		},
		async settle(loops: Promise<unknown>[] = []) {
			let done = false;
			void Promise.all(loops).then(() => {
				done = true;
			});
			for (let i = 0; i < 10_000; i++) {
				await new Promise((resolve) => setImmediate(resolve));
				const stats = writer.stats();
				const fired = timers.fireAll();
				if (done && fired === 0 && stats.queued === 0 && stats.waiting === 0) return;
			}
			throw new Error("没有处理完");
		},
	};
}

const recountRetained = (writer: InstallStatusWriter<Owner>) =>
	writer.retained().reduce((sum, p) => sum + p.payload.buffer.byteLength + PER_MESSAGE_OVERHEAD, 0);

function status(init: Partial<InstallStatus>): InstallStatus {
	return {
		package: "pkg",
		version: "1.0.0",
		state: 2,
		taskId: "",
		output: "",
		installedPackages: [],
		devPackages: [],
		...init,
	} as InstallStatus;
}

function bigStatus(version: string, bytes: number): InstallStatus {
	const metadataJson = JSON.stringify({ pad: "x".repeat(bytes) });
	return status({
		version,
		devPackages: [
			{ name: "dev", source: "/src", metadataJson } as InstallStatus["devPackages"][number],
		],
	});
}

const utf8 = new TextEncoder();

function referenceLength(s: InstallStatus): number {
	const text = (v: string) => 4 + utf8.encode(v).length;
	let n = 4 + 4 + 1;
	for (const p of s.installedPackages) n += text(p.name) + text(p.version);
	for (const p of s.devPackages) n += text(p.name) + text(p.source) + text(p.metadataJson);
	return n + text(s.package) + text(s.version) + text(s.taskId);
}

function expectPlainPending(p: PendingStatus<Owner>) {
	const allowed = new Set(["payload", "digest", "conn", "seq", "queuedAt", "cost", "timer"]);
	for (const key of Reflect.ownKeys(p)) expect(allowed.has(String(key)), String(key)).toBe(true);
	expect(Buffer.isBuffer(p.payload)).toBe(true);
	expect(Buffer.isBuffer(p.digest) && p.digest.length === 32).toBe(true);
	expect(typeof p.cost).toBe("number");
	const noText = (value: unknown, depth: number): void => {
		expect(typeof value).not.toBe("string");
		expect(Array.isArray(value)).toBe(false);
		if (depth > 0 && value && typeof value === "object" && !Buffer.isBuffer(value)) {
			for (const inner of Object.values(value)) noText(inner, depth - 1);
		}
	};
	for (const [key, value] of Object.entries(p)) if (key !== "conn") noText(value, 2);
}

function random(seed: number) {
	let x = seed;
	return () => {
		x = (x * 1103515245 + 12345) % 2 ** 31;
		return x / 2 ** 31;
	};
}

const PIECES = ["a", "z", "é", "中", "😀", "\ud800", "\udc00", "", '"', "\\", "\n"];

function randomText(next: () => number, max: number): string {
	let out = "";
	const n = Math.floor(next() * max);
	for (let i = 0; i < n; i++) out += PIECES[Math.floor(next() * PIECES.length)];
	return out;
}

function entered(value: InstallStatus): InstallStatus {
	const message = create(AgentMessageSchema, { body: { case: "install", value } });
	const out = storable(message);
	if (out.body.case !== "install") throw new Error("不是安装状态");
	return out.body.value;
}

describe("安装状态的写入", () => {
	it("写入设置太小时不能启动", () => {
		expect(
			() =>
				new InstallStatusWriter<Owner>({
					write: async () => true,
					budgetBytes: MAX_STATUS_COST - 1,
				}),
		).toThrow();
		expect(MAX_STATUS_COST).toBeLessThanOrEqual(INSTALL_STATUS_PENDING_BUDGET_BYTES);
	});

	it("很多 Agent 同时上报时，待写的安装状态不会无限增长", async () => {
		// 1188-I1
		const h = harness({ budgetBytes: MAX_STATUS_COST });
		const release = h.hold();
		const large = Math.floor(MAX_STATUS_COST / 3.2);
		const owners = Array.from({ length: 40 }, (_, id) => ({ id }));
		const base = bigStatus("0", large);
		const loops = owners.map((owner) =>
			h.writer.submit(
				owner,
				status({
					...base,
					version: String(owner.id),
					installedPackages: [{ name: `m-${owner.id}`, version: "1" }] as never,
				}),
				"installed",
			),
		);
		await new Promise((resolve) => setImmediate(resolve));
		const stats = h.writer.stats();
		expect(stats.retainedBytes).toBeLessThanOrEqual(MAX_STATUS_COST);
		expect(stats.peakRetainedBytes).toBeLessThanOrEqual(MAX_STATUS_COST);
		expect(stats.waiting).toBeGreaterThan(0);
		expect(recountRetained(h.writer)).toBe(stats.retainedBytes);
		expect(h.allocated).toHaveLength(h.writer.retained().length);

		release();
		await h.settle(loops);
		expect(h.writer.stats().peakRetainedBytes).toBeLessThanOrEqual(MAX_STATUS_COST);
		expect(h.writer.stats().retainedBytes).toBe(0);
		expect(new Set(h.writes.map((w) => w.owner.id)).size).toBe(owners.length);
	}, 60_000);

	it("每台 Agent 最后上报的安装状态都会记下来", async () => {
		// 1188-I2
		const h = harness({ budgetBytes: MAX_STATUS_COST });
		const large = Math.floor(MAX_STATUS_COST / 3.2);
		const owners = Array.from({ length: 12 }, (_, id) => ({ id }));
		const release = h.hold();
		const loops = owners.map(async (owner) => {
			for (let i = 0; i < 3; i++) {
				await h.writer.submit(owner, bigStatus(`${owner.id}-${i}`, large), "installed");
				expect(recountRetained(h.writer)).toBe(h.writer.stats().retainedBytes);
			}
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(h.writer.stats().waiting).toBeGreaterThan(0);
		release();
		await h.settle(loops);
		for (const owner of owners) {
			const last = h.writes.filter((w) => w.owner === owner).at(-1);
			expect(last?.version).toBe(`${owner.id}-2`);
		}
		expect(h.writer.stats().retainedBytes).toBe(0);
		expect(recountRetained(h.writer)).toBe(0);
	}, 60_000);

	it("先上报的先记", async () => {
		// 1188-I3
		const h = harness({ budgetBytes: MAX_STATUS_COST });
		const release = h.hold();
		const big = Math.floor(MAX_STATUS_COST * 0.6);
		const a = { id: 1 };
		const b = { id: 2 };
		const c = { id: 3 };
		const loops = [
			h.writer.submit(a, bigStatus("a", big), "installed"),
			h.writer.submit(b, bigStatus("b", big), "installed"),
			h.writer.submit(c, status({ version: "c" }), "installed"),
		];
		await new Promise((resolve) => setImmediate(resolve));
		expect(h.writer.stats().waiting).toBe(2);
		release();
		await h.settle(loops);
		expect(h.writes.map((w) => w.version)).toEqual(["a", "b", "c"]);
	}, 60_000);

	it("同一台 Agent 连续上报很大的安装状态也都能处理完", async () => {
		// 1188-I4
		const h = harness({ budgetBytes: MAX_STATUS_COST });
		const owner = { id: 1 };
		const max = Math.floor((MAX_STATUS_COST - PER_MESSAGE_OVERHEAD) / 2) - 64 * 1024;
		const twoBig = (version: string) => {
			const s = bigStatus(version, max);
			return status({
				...s,
				devPackages: [...s.devPackages, { ...s.devPackages[0], name: "dev-2" }] as never,
			});
		};
		const loop = (async () => {
			for (const version of ["1", "2", "3"])
				await h.writer.submit(owner, twoBig(version), "installed");
		})();
		const timeout = new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error("没有处理完")), 20_000).unref();
		});
		await Promise.race([loop, timeout]);
		await Promise.race([h.settle([loop]), timeout]);
		expect(h.writes.map((w) => w.version)).toEqual(["1", "3"]);
		expect(h.writer.stats().retainedBytes).toBe(0);
	}, 60_000);

	it("连接结束、被替换或控制面关闭之后，没记下的安装状态不再占用内存", async () => {
		// 1188-I5
		const h = harness({ budgetBytes: MAX_STATUS_COST });
		const big = Math.floor(MAX_STATUS_COST * 0.6);
		const early = { id: 0 };
		await h.writer.submit(early, status({ version: "early-1" }), "installed");
		await h.writer.submit(early, status({ version: "early-2" }), "installed");
		expect(h.writer.retained()).toHaveLength(1);

		const release = h.hold();
		const a = { id: 1 };
		const b = { id: 2 };
		const writingA = h.writer.submit(a, bigStatus("a", big), "installed");
		const waitingB = h.writer.submit(b, bigStatus("b", big), "installed");
		await new Promise((resolve) => setImmediate(resolve));
		expect(h.writer.stats().waiting).toBe(1);

		h.writer.forget(b);
		await waitingB;
		expect(h.writer.stats().waiting).toBe(0);
		h.writer.forget(early);
		expect(recountRetained(h.writer)).toBe(h.writer.stats().retainedBytes);

		const c = { id: 3 };
		const queuedC = h.writer.submit(c, status({ version: "c" }), "installed");
		h.writer.close();
		await queuedC;
		expect(h.timers.live()).toBe(0);
		release();
		await writingA;
		await h.settle();
		expect(h.writer.stats().retainedBytes).toBe(0);
		expect(h.writes.map((w) => w.version)).toEqual(["early-1", "a"]);
		await h.writer.submit(c, status({ version: "late" }), "installed");
		expect(h.writer.stats().retainedBytes).toBe(0);
	}, 60_000);

	it("待写的安装状态占用的内存和登记的一致", async () => {
		// 1188-I6
		const next = random(1188);
		const samples: InstallStatus[] = [
			status({ installedPackages: [{ name: "one", version: "1" }] as never }),
			status({ package: "", version: "", taskId: "" }),
			status({
				installedPackages: Array.from({ length: 4096 }, (_, i) => ({
					name: `p${i}`,
					version: randomText(next, 3),
				})) as never,
				devPackages: Array.from({ length: 4096 }, (_, i) => ({
					name: `d${i}`,
					source: randomText(next, 4),
					metadataJson: "{}",
				})) as never,
			}),
			status({
				package: "x".repeat(10_000),
				installedPackages: [{ name: "y".repeat(10_000), version: "1" }] as never,
				devPackages: [{ name: "big", source: "s".repeat(64 * 1024), metadataJson: "{}" }] as never,
			}),
		];
		for (let i = 0; i < 8; i++) {
			samples.push(
				status({
					package: randomText(next, 20),
					version: randomText(next, 8),
					installedPackages: Array.from({ length: Math.floor(next() * 50) }, () => ({
						name: randomText(next, 12),
						version: randomText(next, 6),
					})) as never,
					devPackages: Array.from({ length: Math.floor(next() * 5) }, () => ({
						name: randomText(next, 12),
						source: randomText(next, 30),
						metadataJson: JSON.stringify({ note: randomText(next, 40) }),
					})) as never,
				}),
			);
		}
		const statuses = samples.map(entered);

		const check = async (allocate?: (bytes: number) => Buffer) => {
			const h = harness(allocate ? { allocate } : {});
			const byOwner = new Map<Owner, InstallStatus>();
			const windowed = statuses.slice(0, 3).map((_, id) => ({ id: 100 + id }));
			for (const owner of windowed)
				await h.writer.submit(owner, status({ version: "first" }), "installed");
			const release = h.hold();
			const loops = statuses.map((s, i) => {
				const owner = windowed[i] ?? { id: i };
				byOwner.set(owner, s);
				return h.writer.submit(owner, s, "installing");
			});
			await new Promise((resolve) => setImmediate(resolve));
			const held = h.writer.retained();
			expect(held).toHaveLength(statuses.length);
			for (const p of held) {
				expectPlainPending(p);
				expect(p.cost).toBeGreaterThanOrEqual(p.payload.byteLength);
				expect(p.cost - p.payload.byteLength).toBeGreaterThanOrEqual(PER_MESSAGE_OVERHEAD);
				expect(p.cost).toBeLessThanOrEqual(MAX_STATUS_COST);
				expect(p.payload.byteLength).toBe(referenceLength(byOwner.get(p.conn) as InstallStatus));
			}
			expect(recountRetained(h.writer)).toBe(h.writer.stats().retainedBytes);
			release();
			await h.settle(loops);
			expect(h.writer.stats().retainedBytes).toBe(0);
			return held;
		};

		for (const p of await check()) {
			expect(
				p.payload.buffer.byteLength === p.payload.byteLength && p.payload.byteOffset === 0,
			).toBe(true);
		}
		const views = await check((bytes) => Buffer.allocUnsafeSlow(bytes + 4096).subarray(0, bytes));
		for (const p of views) expect(p.payload.buffer.byteLength === p.payload.byteLength).toBe(false);
	}, 60_000);

	it("待写的安装状态不保留原来的消息", async () => {
		// 1188-I7
		const h = harness();
		const owner = { id: 1 };
		await h.writer.submit(owner, status({ version: "first" }), "installed");
		const report = () =>
			h.writer.submit(
				owner,
				entered(
					status({ version: "second", installedPackages: [{ name: "a", version: "1" }] as never }),
				),
				"installed",
			);
		await report();
		await new Promise((resolve) => setImmediate(resolve));
		const [pending] = h.writer.retained();
		expect(pending).toBeDefined();
		if (!pending) return;
		expectPlainPending(pending);
		expect(
			pending.payload.buffer.byteLength === pending.payload.byteLength &&
				pending.payload.byteOffset === 0,
		).toBe(true);
	});
});
