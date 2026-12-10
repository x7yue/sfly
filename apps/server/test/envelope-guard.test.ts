// 认证之后按消息读请求流：每次唤醒读多少、读到一半停住的对端、每条消息的缓冲什么时候留出和归还。
import { Readable } from "node:stream";
import { Code, type ConnectError } from "@connectrpc/connect";
import { pipe, transformSplitEnvelope } from "@connectrpc/connect/protocol";
import { describe, expect, it } from "vitest";
import {
	EnvelopeGuard,
	type EnvelopeGuardOptions,
	type FrameClaim,
	type SettleReason,
} from "../src/gateway/envelope-guard.js";
import { InputRegistry } from "../src/gateway/input-registry.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function frame(payload: Buffer, flag = 0): Buffer {
	const header = Buffer.alloc(5);
	header[0] = flag;
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

function header(declared: number): Buffer {
	const bytes = Buffer.alloc(5);
	bytes.writeUInt32BE(declared, 1);
	return bytes;
}

/** 内容按序号可辨认的载荷。 */
function payloadOf(index: number, size: number): Buffer {
	const bytes = Buffer.alloc(size);
	for (let i = 0; i < size; i++) bytes[i] = (index * 31 + i) & 0xff;
	return bytes;
}

interface Segment {
	reads: number;
	bytes: number;
	frames: number;
}

/** 每次唤醒最多交出的条数、最多读的字节数，和一次最多读的字节数。 */
const FRAMES_PER_TURN = 64;
const BYTES_PER_TURN = 64 * 1024;
const READ_BYTES = 16 * 1024;
/** 一次唤醒读的次数由前两个上限推出来：头至多（条数 + 1）次，载荷读完至多条数次，读满一次的量而没读完至多（字节 / 一次的量）次，最后读空或读到字节上限 1 次。 */
const READS_PER_TURN = 2 * FRAMES_PER_TURN + Math.floor(BYTES_PER_TURN / READ_BYTES) + 2;

interface Run {
	guard: EnvelopeGuard;
	stream: Readable;
	registry: InputRegistry;
	payloads: Buffer[];
	/** 每次让出之间读了几次、读了多少字节、交出了几条。 */
	segments: Segment[];
	deferred: number;
	steps: Array<{ step: string; seq: number }>;
	settled: Array<{ seq: number; reason: SettleReason }>;
	acquired: number[];
	/** 收到的标记（交给连接库的字节）。 */
	markers: Buffer[];
	done: Promise<unknown>;
}

function start(
	chunks: Buffer[],
	options: Partial<EnvelopeGuardOptions> & {
		/** 拿到一条之后怎样结清（不给就立刻按已处理结清）。 */
		consume?: (claim: FrameClaim, guard: EnvelopeGuard) => void | Promise<void>;
		ended?: boolean;
	} = {},
): Run {
	const stream = new Readable({ read() {} });
	for (const chunk of chunks) stream.push(chunk);
	if (options.ended) stream.push(null);
	const registry = options.registry ?? new InputRegistry();
	const acquire = registry.acquire.bind(registry);
	const acquired: number[] = [];
	registry.acquire = (owner, bytes) => {
		acquired.push(bytes);
		return acquire(owner, bytes);
	};
	const segments: Segment[] = [{ reads: 0, bytes: 0, frames: 0 }];
	const last = () => segments[segments.length - 1] as Segment;
	const run: Omit<Run, "guard" | "done"> = {
		stream,
		registry,
		payloads: [],
		segments,
		deferred: 0,
		steps: [],
		settled: [],
		acquired,
		markers: [],
	};
	const guard = new EnvelopeGuard({
		readMaxBytes: 1 << 20,
		tooLargeMessage: (size, limit) => `too large: ${size} > ${limit}`,
		...options,
		stream,
		registry,
		defer: (callback) => {
			segments.push({ reads: 0, bytes: 0, frames: 0 });
			(options.defer ?? setImmediate)(callback);
		},
		observer: {
			read: ({ received }) => {
				last().reads += 1;
				last().bytes += received;
			},
			frame: () => {
				last().frames += 1;
			},
			deferred: () => {
				run.deferred += 1;
			},
			step: (step, claim) => run.steps.push({ step, seq: claim.seq }),
			settled: (claim, reason) => run.settled.push({ seq: claim.seq, reason }),
		},
	});
	const done = (async () => {
		for await (const marker of guard.markers()) {
			run.markers.push(Buffer.from(marker));
			const claim = guard.take();
			if (claim.voided) continue;
			run.payloads.push(Buffer.from(claim.payload));
			if (options.consume) await options.consume(claim, guard);
			else guard.settle(claim, "processed");
		}
	})().then(
		() => undefined,
		(error: unknown) => error,
	);
	return Object.assign(run, { guard, done });
}

describe("每次唤醒读的量有上限", () => {
	it("一条流上已经排着很多块：每次唤醒读的字节数有上限，读满就让出，之后接着读到读完，内容和次序不变", async () => {
		const count = 1000;
		const chunks = Array.from({ length: count }, (_, i) => frame(payloadOf(i, 4091)));
		let bystander = -1;
		const run = start(chunks, { ended: true });
		setImmediate(() => {
			bystander = run.payloads.length;
		});
		expect(await run.done).toBeUndefined();
		expect(run.payloads).toHaveLength(count);
		run.payloads.forEach((payload, i) => {
			expect(payload.equals(payloadOf(i, 4091))).toBe(true);
		});
		for (const segment of run.segments) {
			expect(segment.bytes).toBeLessThanOrEqual(BYTES_PER_TURN);
			expect(segment.frames).toBeLessThanOrEqual(FRAMES_PER_TURN);
			expect(segment.reads).toBeLessThanOrEqual(READS_PER_TURN);
		}
		// 每条 4096 字节：先到字节的上限。
		expect(run.segments.length).toBeGreaterThanOrEqual(Math.ceil((count * 4096) / BYTES_PER_TURN));
		expect(run.deferred).toBeGreaterThan(0);
		expect(bystander).toBeGreaterThanOrEqual(0);
		expect(bystander).toBeLessThan(count);
		expect(run.stream.readableLength).toBe(0);
		expect(run.markers.every((m) => m.length === 5 && m.readUInt32BE(1) === 0)).toBe(true);
	});

	it("很多很小的消息排在一块里：每次唤醒交出的条数有上限，读满就让出，之后接着读完", async () => {
		const count = 4000;
		const chunk = Buffer.concat(
			Array.from({ length: count }, (_, i) => frame(Buffer.from([i & 0xff]))),
		);
		let bystander = -1;
		const run = start([chunk], { ended: true });
		setImmediate(() => {
			bystander = run.payloads.length;
		});
		expect(await run.done).toBeUndefined();
		expect(run.payloads).toHaveLength(count);
		expect(run.payloads.map((p) => p[0])).toEqual(
			Array.from({ length: count }, (_, i) => i & 0xff),
		);
		for (const segment of run.segments) {
			expect(segment.frames).toBeLessThanOrEqual(FRAMES_PER_TURN);
			expect(segment.bytes).toBeLessThanOrEqual(BYTES_PER_TURN);
			expect(segment.reads).toBeLessThanOrEqual(READS_PER_TURN);
		}
		// 每条 6 字节：字节远没到上限，先到条数的上限。
		expect(run.segments.length).toBeGreaterThanOrEqual(Math.ceil(count / FRAMES_PER_TURN));
		expect(bystander).toBeGreaterThanOrEqual(0);
		expect(bystander).toBeLessThan(count);
	});

	it("一条消息拆成很多 1 字节的块：每次唤醒读的次数和字节数仍在上限内，内容不变", async () => {
		const payload = payloadOf(7, 3000);
		const bytes = frame(payload);
		const chunks = Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1));
		const run = start(chunks, { ended: true });
		expect(await run.done).toBeUndefined();
		expect(run.payloads).toHaveLength(1);
		expect(run.payloads[0]?.equals(payload)).toBe(true);
		for (const segment of run.segments) {
			expect(segment.reads).toBeLessThanOrEqual(READS_PER_TURN);
			expect(segment.bytes).toBeLessThanOrEqual(BYTES_PER_TURN);
		}
	});

	it("处理消息时去等了别的事：等回来之后照样接着读，不会停住", async () => {
		const count = 50;
		const chunks = Array.from({ length: count }, (_, i) => frame(payloadOf(i, 100)));
		const run = start(chunks, {
			ended: true,
			consume: async (claim, guard) => {
				await new Promise<void>((resolve) => setTimeout(resolve, 1));
				guard.settle(claim, "processed");
			},
		});
		expect(await run.done).toBeUndefined();
		expect(run.payloads).toHaveLength(count);
		expect(run.stream.readableLength).toBe(0);
	});
});

describe("对端发了一部分就停住", () => {
	it("载荷只到了一部分：已经到的字节都被读走，不留在流上", async () => {
		const run = start([header(1000), Buffer.alloc(300, 1)]);
		for (let i = 0; i < 5; i++) await tick();
		expect(run.stream.readableLength).toBe(0);
		const read = run.segments.reduce((sum, s) => sum + s.bytes, 0);
		expect(read).toBe(305);
		expect(run.registry.held).toBe(1000);
		expect(run.payloads).toHaveLength(0);
		run.stream.push(Buffer.alloc(700, 2));
		run.stream.push(null);
		expect(await run.done).toBeUndefined();
		expect(run.payloads).toHaveLength(1);
		expect(run.payloads[0]?.subarray(0, 300).every((b) => b === 1)).toBe(true);
		expect(run.payloads[0]?.subarray(300).every((b) => b === 2)).toBe(true);
	});

	it("头只到了一部分：已经到的字节都被读走，还没有留出缓冲", async () => {
		const run = start([Buffer.from([0, 0, 0])]);
		for (let i = 0; i < 5; i++) await tick();
		expect(run.stream.readableLength).toBe(0);
		expect(run.registry.count).toBe(0);
		expect(run.acquired).toEqual([]);
		run.stream.push(Buffer.from([0, 4, 9, 9, 9, 9]));
		run.stream.push(null);
		expect(await run.done).toBeUndefined();
		expect(run.acquired).toEqual([4]);
		expect(run.payloads.map((p) => [...p])).toEqual([[9, 9, 9, 9]]);
	});
});

describe("前一条结清之前", () => {
	it("前一条还没结清：不读下一条的头，结清之后才读", async () => {
		const claims: FrameClaim[] = [];
		const second = frame(payloadOf(2, 40));
		const run = start([Buffer.concat([frame(payloadOf(1, 40)), second])], {
			consume: (claim) => {
				claims.push(claim);
			},
		});
		for (let i = 0; i < 5; i++) await tick();
		expect(claims).toHaveLength(1);
		expect(run.stream.readableLength).toBe(second.length);
		expect(run.registry.count).toBe(1);
		run.guard.settle(claims[0] as FrameClaim, "processed");
		for (let i = 0; i < 5; i++) await tick();
		expect(claims).toHaveLength(2);
		expect(run.stream.readableLength).toBe(0);
		run.guard.settle(claims[1] as FrameClaim, "processed");
		run.stream.push(null);
		expect(await run.done).toBeUndefined();
		expect(run.registry.count).toBe(0);
	});

	it("等一条结清：结清之前开始等的，结清时等到；结清之后才等的，立刻等到", async () => {
		const held: FrameClaim[] = [];
		const run = start([frame(payloadOf(1, 8))], {
			consume: (claim) => {
				held.push(claim);
			},
		});
		for (let i = 0; i < 5; i++) await tick();
		const first = held[0] as FrameClaim;
		let early = false;
		void first.done.then(() => {
			early = true;
		});
		await tick();
		expect(early).toBe(false);
		run.guard.settle(first, "processed");
		await tick();
		expect(early).toBe(true);
		run.stream.push(null);
		expect(await run.done).toBeUndefined();

		const settled: FrameClaim[] = [];
		const quick = start([frame(payloadOf(2, 8))], {
			ended: true,
			consume: (claim, guard) => {
				guard.settle(claim, "processed");
				settled.push(claim);
			},
		});
		expect(await quick.done).toBeUndefined();
		let late = false;
		void (settled[0] as FrameClaim).done.then(() => {
			late = true;
		});
		await tick();
		expect(late).toBe(true);
	});
});

describe("每条消息的缓冲", () => {
	const settledOnce = (run: Run) => {
		const seqs = run.settled.map((s) => s.seq);
		expect(new Set(seqs).size).toBe(seqs.length);
		const returns = run.steps.filter((s) => s.step === "return").map((s) => s.seq);
		expect(new Set(returns).size).toBe(returns.length);
		expect(run.registry.held).toBe(0);
		expect(run.registry.count).toBe(0);
	};

	it("头收齐时按声明的长度留出一块，处理完就归还；空消息不留", async () => {
		const run = start([frame(Buffer.alloc(0)), frame(payloadOf(1, 64)), frame(payloadOf(2, 9))], {
			ended: true,
		});
		expect(await run.done).toBeUndefined();
		expect(run.acquired).toEqual([0, 64, 9]);
		expect(run.settled.map((s) => s.reason)).toEqual(["processed", "processed", "processed"]);
		settledOnce(run);
	});

	it("处理失败：归还一次，重复结清没有效果", async () => {
		const run = start([frame(payloadOf(1, 64))], {
			ended: true,
			consume: (claim, guard) => {
				guard.settle(claim, "failed");
				guard.settle(claim, "processed");
				guard.settle(claim, "failed");
			},
		});
		expect(await run.done).toBeUndefined();
		expect(run.settled).toEqual([{ seq: 1, reason: "failed" }]);
		expect(run.steps).toEqual([{ step: "return", seq: 1 }]);
		settledOnce(run);
	});

	it("载荷不足就结束：报错，留出的那块归还一次", async () => {
		const run = start([header(100), Buffer.alloc(10)], { ended: true });
		const error = (await run.done) as Error;
		expect(error.message).toContain("incomplete envelope");
		expect(run.acquired).toEqual([100]);
		expect(run.settled).toEqual([{ seq: 1, reason: "ended" }]);
		settledOnce(run);
	});

	it("头不完整就结束：报错，从没留出缓冲", async () => {
		const run = start([Buffer.from([0, 0])], { ended: true });
		const error = (await run.done) as Error;
		expect(error.message).toContain("incomplete envelope");
		expect(run.acquired).toEqual([]);
		settledOnce(run);
	});

	it("太长的消息：不留出缓冲，按上限拒绝", async () => {
		const run = start([header(2000)], { readMaxBytes: 1000 });
		const error = (await run.done) as ConnectError;
		expect(error.code).toBe(Code.ResourceExhausted);
		expect(error.rawMessage).toBe("too large: 2000 > 1000");
		expect(run.acquired).toEqual([]);
		expect(run.settled).toEqual([{ seq: 1, reason: "refused" }]);
		settledOnce(run);
	});

	it("收到一半时这条请求结束：归还一次", async () => {
		const run = start([header(100), Buffer.alloc(10)]);
		for (let i = 0; i < 5; i++) await tick();
		expect(run.registry.held).toBe(100);
		run.guard.close();
		run.guard.close();
		await run.done;
		expect(run.settled).toEqual([{ seq: 1, reason: "ended" }]);
		settledOnce(run);
	});

	it("收齐、还没被取走时这条请求结束：这一条作废，归还一次", async () => {
		const stream = new Readable({ read() {} });
		stream.push(frame(payloadOf(1, 32)));
		const registry = new InputRegistry();
		const steps: string[] = [];
		const guard = new EnvelopeGuard({
			stream,
			registry,
			readMaxBytes: 1000,
			tooLargeMessage: () => "",
			observer: { step: (step) => steps.push(step) },
		});
		const markers = guard.markers();
		const first = await markers.next();
		expect(first.done).toBe(false);
		expect(registry.count).toBe(1);
		guard.close();
		const claim = guard.take();
		expect(claim.voided).toBe(true);
		guard.settle(claim, "processed");
		expect(steps).toEqual(["void", "return"]);
		expect(registry.count).toBe(0);
		expect((await markers.next()).done).toBe(true);
	});
});

describe("缓冲登记", () => {
	const owner = () => ({ inputRegistry: undefined, inputBytes: 0 });

	it("反复登记、归还之后，个数和字节回到零，登记对象上不留记录，也不改动任何集合", () => {
		const registry = new InputRegistry();
		const owners = Array.from({ length: 64 }, owner);
		const touched: string[] = [];
		const methods = [
			[Map.prototype, "set"],
			[Map.prototype, "delete"],
			[Set.prototype, "add"],
			[Set.prototype, "delete"],
			[WeakMap.prototype, "set"],
			[WeakMap.prototype, "delete"],
			[WeakSet.prototype, "add"],
			[WeakSet.prototype, "delete"],
		] as const;
		const originals = methods.map(([proto, name]) => {
			const original = (proto as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
			(proto as unknown as Record<string, unknown>)[name] = function (
				this: unknown,
				...args: unknown[]
			) {
				touched.push(name);
				return original?.apply(this, args);
			};
			return original;
		});
		// 打桩期间只记读数，断言放到还原之后，免得断言自己的集合操作混进来。
		const full: [number, number][] = [];
		const released: boolean[] = [];
		try {
			for (let round = 0; round < 100; round++) {
				for (const [i, o] of owners.entries()) registry.acquire(o, i);
				full.push([registry.count, registry.held]);
				for (const o of owners) released.push(registry.release(o));
			}
		} finally {
			methods.forEach(([proto, name], i) => {
				(proto as unknown as Record<string, unknown>)[name] = originals[i];
			});
		}
		expect(touched).toEqual([]);
		expect(new Set(full.map(([count, held]) => `${count}/${held}`))).toEqual(
			new Set([`${owners.length}/${(owners.length * (owners.length - 1)) / 2}`]),
		);
		expect(released.length).toBe(100 * owners.length);
		expect(released.every(Boolean)).toBe(true);
		expect(registry.count).toBe(0);
		expect(registry.held).toBe(0);
		for (const o of owners) expect(o).toEqual({ inputRegistry: undefined, inputBytes: 0 });
	});

	it("同一个对象重复登记报错；没登记过、已经归还或登记在别的表上，归还返回 false 且不改动读数", () => {
		const registry = new InputRegistry();
		const other = new InputRegistry();
		const o = owner();
		registry.acquire(o, 10);
		expect(() => registry.acquire(o, 10)).toThrow();
		expect(() => other.acquire(o, 10)).toThrow();
		expect(other.release(o)).toBe(false);
		expect(registry.release(owner())).toBe(false);
		expect([registry.count, registry.held, other.count, other.held]).toEqual([1, 10, 0, 0]);
		expect(registry.release(o)).toBe(true);
		expect(registry.release(o)).toBe(false);
		expect([registry.count, registry.held]).toEqual([0, 0]);
	});
});

describe("交给连接库的标记", () => {
	it("连接库按标记切出空消息，标志字节照原样；切完之后交出去的每个标记内容都没变", async () => {
		const flags = [0, 1, 0, 0, 1, 1, 0, 1];
		const stream = new Readable({ read() {} });
		for (const [i, flag] of flags.entries()) stream.push(frame(payloadOf(i, 3), flag));
		stream.push(null);
		const guard = new EnvelopeGuard({
			readMaxBytes: 1000,
			tooLargeMessage: () => "",
			stream,
			registry: new InputRegistry(),
		});
		const handed: Uint8Array[] = [];
		async function* recorded() {
			for await (const marker of guard.markers()) {
				handed.push(marker);
				yield marker;
			}
		}
		const seen: Array<{ flags: number; length: number }> = [];
		for await (const env of pipe(recorded(), transformSplitEnvelope(1000))) {
			seen.push({ flags: env.flags, length: env.data.byteLength });
			guard.settle(guard.take(), "processed");
		}
		expect(seen).toEqual(flags.map((flag) => ({ flags: flag, length: 0 })));
		expect(handed.map((marker) => [...marker])).toEqual(flags.map((flag) => [flag, 0, 0, 0, 0]));
	});
});
