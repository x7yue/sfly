// 认证之后每条消息的缓冲只有一份：只留出一块按声明长度的缓冲，连接库不再为它另分配；
// 握手消息之后紧跟的字节按握手的规矩处理；连接库只解析收齐之后交给它的标记。
import { connect as connectHttp2, Http2ServerRequest } from "node:http2";
import { Readable } from "node:stream";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentMessageSchema, LogLevel, LogSource } from "@sfly/proto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AllocationProbe, startAllocationProbe } from "./support/allocation-probe.js";
import { connectTarget, type Step } from "./support/envelope-diff.js";
import { frame, hello, message, setup } from "./support/handshake-harness.js";
import { type ParseObserver, startParseObserver } from "./support/parse-observer.js";

const LARGE = 64 * 1024 * 1024;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function header(declared: number): Buffer {
	const bytes = Buffer.alloc(5);
	bytes.writeUInt32BE(declared, 1);
	return bytes;
}

const heartbeat = () => frame(message({ body: { case: "heartbeat", value: {} } }));
const flagged = (payload: Buffer, flag: number) => {
	const bytes = frame(payload);
	bytes[0] = flag;
	return bytes;
};

describe("认证之后每条消息的缓冲", () => {
	const harness = setup({ readMaxBytes: LARGE });
	let port = 0;
	let probe: AllocationProbe | undefined;
	let drive: ReturnType<typeof connectTarget>;
	/** 发送用的字节在开始记录之前就准备好。 */
	const part = Buffer.alloc(2 * 1024 * 1024, 3);

	beforeAll(async () => {
		const gateway = await harness.start();
		port = Number(new URL(gateway.url).port);
		drive = connectTarget({
			port,
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		});
	});
	afterAll(async () => {
		probe?.stop();
		drive.close();
		await harness.close();
	});

	const mark = (phase: string): Step => ({
		until: () => {
			probe?.mark(phase);
			return true;
		},
	});

	const observe = async (steps: Step[]) => {
		probe = startAllocationProbe(1024 * 1024);
		try {
			const outcome = await drive.drive((name) => hello(name, "t"), steps);
			probe.mark("after-end");
			await sleep(50);
			return { outcome, probe, held: probe.held() };
		} finally {
			probe.stop();
		}
	};

	const headerArrived = (): Step => ({
		until: () => (probe?.of("input").length ?? 0) > 0,
	});

	it.each([
		{ name: "声明很长的头收齐之后就结束", tail: [] as Step[], ending: { end: true } as Step },
		{ name: "收到一部分载荷之后结束", tail: [{ write: part }], ending: { end: true } as Step },
		{ name: "收到一部分载荷之后取消", tail: [{ write: part }], ending: { cancel: true } as Step },
	])("$name：只有一块按声明长度留出的缓冲，连接库没有另分配，结束之后归还", async ({
		tail,
		ending,
	}) => {
		const {
			outcome,
			probe: seen,
			held,
		} = await observe([
			mark("header"),
			{ write: header(LARGE) },
			headerArrived(),
			mark("after-header"),
			...tail,
			{ wait: 50 },
			mark("truncated"),
			ending,
		]);
		expect(outcome.closed).toBe(true);
		expect(seen.of("input", "header")).toEqual([LARGE]);
		expect(seen.of("input")).toEqual([LARGE]);
		expect(seen.of("library")).toEqual([]);
		expect(held).toEqual({ bytes: 0, count: 0 });
		expect(outcome.handled).toEqual([]);
	});

	it("头只到一半就结束：没有留出缓冲，连接库也没有分配", async () => {
		const {
			outcome,
			probe: seen,
			held,
		} = await observe([{ write: header(LARGE).subarray(0, 3) }, { wait: 50 }, { end: true }]);
		expect(outcome.closed).toBe(true);
		expect(seen.of("input")).toEqual([]);
		expect(seen.of("library")).toEqual([]);
		expect(held).toEqual({ bytes: 0, count: 0 });
	});
});

describe("握手消息之后紧跟的字节", () => {
	const harness = setup({});
	let port = 0;
	let drive: ReturnType<typeof connectTarget>;
	beforeAll(async () => {
		const gateway = await harness.start();
		port = Number(new URL(gateway.url).port);
		drive = connectTarget({
			port,
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		});
	});
	afterAll(async () => {
		drive.close();
		await harness.close();
	});

	/** 握手消息和后面的字节一起写出去，不等回复。 */
	const sendTogether = async (after: Buffer) => {
		const session = connectHttp2(`http://127.0.0.1:${port}`);
		session.on("error", () => {});
		const stream = session.request({
			":method": "POST",
			":path": "/sfly.agent.v1.AgentGateway/Session",
			"content-type": "application/grpc",
			te: "trailers",
		});
		stream.on("error", () => {});
		let data = 0;
		stream.on("data", (chunk: Buffer) => {
			data += chunk.length;
		});
		const closed = new Promise<void>((resolve) => stream.on("close", () => resolve()));
		const before = harness.received.length;
		stream.write(Buffer.concat([hello("together", "t"), after]));
		await Promise.race([closed, sleep(3000)]);
		session.destroy();
		return { closed: stream.closed, data, handled: harness.received.length - before };
	};

	it.each([
		{ name: "后面跟着一整条消息", after: heartbeat() },
		{ name: "后面跟着半个头", after: heartbeat().subarray(0, 3) },
	])("和握手消息在同一块里，$name：这条请求被拒绝，后面的字节没有被处理", async ({ after }) => {
		const got = await sendTogether(after);
		expect(got.closed).toBe(true);
		expect(got.data).toBe(0);
		expect(got.handled).toBe(0);
	});

	it("连上之后的第一块里是一整条消息和下一条的半个头：按顺序各处理一次", async () => {
		const first = heartbeat();
		const second = frame(message({ body: { case: "heartbeat", value: { runningTasks: [] } } }));
		const outcome = await drive.drive(
			(name) => hello(name, "t"),
			[
				{ write: Buffer.concat([first, second.subarray(0, 3)]) },
				{ wait: 30 },
				{ write: second.subarray(3) },
				{ write: Buffer.concat([heartbeat(), heartbeat().subarray(0, 1)]) },
				{ wait: 30 },
				{ write: heartbeat().subarray(1) },
				{ end: true },
			],
		);
		expect(outcome.handled).toEqual(["heartbeat", "heartbeat", "heartbeat", "heartbeat"]);
		expect(outcome.errors).toEqual([]);
		expect(outcome.closed).toBe(true);
	});
});

describe("连接库解析到的内容", () => {
	const harness = setup({ readMaxBytes: 1024 * 1024 });
	let observer: ParseObserver | undefined;
	let drive: ReturnType<typeof connectTarget>;
	beforeAll(async () => {
		const gateway = await harness.start();
		drive = connectTarget({
			port: Number(new URL(gateway.url).port),
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		});
	});
	afterAll(async () => {
		observer?.stop();
		drive.close();
		await harness.close();
	});

	it("认证之后连接库每条只解析到一个空的标记，消息本身只解码一次，处理器收到的内容不变", async () => {
		const lines = Array.from({ length: 400 }, (_, i) => ({
			seq: BigInt(i + 1),
			timeUnixMs: 1n,
			source: LogSource.STDOUT,
			level: LogLevel.INFO,
			text: `line ${i} ${"x".repeat(200)}`,
		}));
		const logs = toBinary(
			AgentMessageSchema,
			create(AgentMessageSchema, {
				body: { case: "logs", value: { taskId: "t-1", attempt: 1, lines } },
			}),
		);
		const beat = message({ body: { case: "heartbeat", value: {} } });
		observer = startParseObserver();
		const seen = observer;
		const before = harness.received.length;
		try {
			const outcome = await drive.drive(
				(name) => hello(name, "t"),
				[
					{
						until: () => {
							seen.reset();
							return true;
						},
					},
					{ write: frame(beat) },
					{ write: frame(logs) },
					{ until: () => harness.received.length >= before + 2 },
					{ end: true },
				],
			);
			expect(outcome.handled).toEqual(["heartbeat", "logs"]);
			expect(seen.lengths("library")).toEqual([0, 0]);
			expect(seen.lengths("inline")).toEqual([beat.length, logs.length]);
		} finally {
			observer.stop();
			observer = undefined;
		}
		const got = harness.received.at(-1);
		expect(got?.body.case).toBe("logs");
		const value = got?.body.case === "logs" ? got.body.value : undefined;
		expect(value?.lines.map((l) => l.text)).toEqual(lines.map((l) => l.text));
	});
});

describe("每条消息不论怎样结束，缓冲都归还", () => {
	let fail = false;
	let hold: Promise<void> | undefined;
	const harness = setup({
		onMessage: async () => {
			if (hold !== undefined) await hold;
			if (fail) {
				fail = false;
				throw new Error("处理失败");
			}
		},
	});
	let drive: ReturnType<typeof connectTarget>;
	let probe: AllocationProbe | undefined;
	beforeAll(async () => {
		const gateway = await harness.start();
		drive = connectTarget({
			port: Number(new URL(gateway.url).port),
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		});
	});
	afterAll(async () => {
		probe?.stop();
		drive.close();
		await harness.close();
	});

	const observe = async (steps: Step[]) => {
		probe = startAllocationProbe(1 << 30);
		try {
			const outcome = await drive.drive((name) => hello(name, "t"), steps);
			await sleep(50);
			return { outcome, held: probe.held() };
		} finally {
			probe.stop();
			probe = undefined;
		}
	};

	it("连接库不接受的标志：这条流结束，缓冲归还", async () => {
		const { outcome, held } = await observe([
			{ write: heartbeat() },
			{ write: flagged(Buffer.alloc(100, 1), 1) },
			{ wait: 30 },
			{ write: heartbeat() },
		]);
		expect(outcome.handled).toEqual(["heartbeat"]);
		expect(outcome.closed).toBe(true);
		expect(held).toEqual({ bytes: 0, count: 0 });
	});

	it("解不出来的消息：这条流结束，缓冲归还，之后的帧不再处理", async () => {
		const { outcome, held } = await observe([
			{ write: heartbeat() },
			{ write: frame(Buffer.from([0xff, 0xff, 0xff])) },
			{ wait: 30 },
			{ write: heartbeat() },
		]);
		expect(outcome.handled).toEqual(["heartbeat"]);
		expect(outcome.errors).toHaveLength(1);
		expect(outcome.closed).toBe(true);
		expect(held).toEqual({ bytes: 0, count: 0 });
	});

	it("处理失败：记一条错误，缓冲归还，下一条照常处理", async () => {
		const { outcome, held } = await observe([
			{
				until: () => {
					fail = true;
					return true;
				},
			},
			{ write: heartbeat() },
			{ until: () => !fail },
			{ write: heartbeat() },
			{ wait: 30 },
			{ end: true },
		]);
		expect(outcome.handled).toEqual(["heartbeat", "heartbeat"]);
		expect(outcome.errors).toHaveLength(1);
		expect(outcome.closed).toBe(true);
		expect(held).toEqual({ bytes: 0, count: 0 });
	});

	it("处理还没结束时这条流被取消：处理结束之后缓冲归还", async () => {
		let release = () => {};
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const before = harness.received.length;
		let during: { bytes: number; count: number } | undefined;
		try {
			const { outcome, held } = await observe([
				{ write: heartbeat() },
				{ until: () => harness.received.length > before },
				{
					until: () => {
						during = probe?.held();
						return true;
					},
				},
				{ cancel: true },
				{ wait: 30 },
				{
					until: () => {
						hold = undefined;
						release();
						return true;
					},
				},
			]);
			expect(outcome.closed).toBe(true);
			expect(during?.count).toBe(1);
			expect(held).toEqual({ bytes: 0, count: 0 });
		} finally {
			hold = undefined;
			release();
		}
	});
});

describe("一条流上已经积了很多条消息", () => {
	const harness = setup({});
	let drive: ReturnType<typeof connectTarget>;
	beforeAll(async () => {
		const gateway = await harness.start();
		drive = connectTarget({
			port: Number(new URL(gateway.url).port),
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		});
	});
	afterAll(async () => {
		drive.close();
		await harness.close();
	});

	it("一次写来很多条：每次唤醒交出的条数和读的字节数、次数有上限，读满就让出，之后接着读完，每条按顺序处理一次", async () => {
		const count = 400;
		const frames = Array.from({ length: count }, (_, i) =>
			frame(
				message({
					body: { case: "logs", value: { taskId: `t-${i}`, attempt: 1, lines: [] } },
				}),
			),
		);
		const batch = Buffer.concat(frames);
		/** 每条消息最后一个字节在这批字节里的位置：读到这里，这一条就收齐交出。 */
		const ends: number[] = [];
		for (const bytes of frames) ends.push((ends.at(-1) ?? 0) + bytes.length);

		// 守卫在两处重新给额度：让出回来时，以及读空后等到新数据时。这里在同样的两处分段，每段就是一次唤醒：
		// 让出的回调交给 setImmediate；读空时守卫读一次 0 字节、转去等「可读」，之前已经来过「可读」就直接接着读、不重新给。
		type Wakeup = { frames: number; reads: number; bytes: number };
		const wakeups: Wakeup[] = [];
		let current: Wakeup = { frames: 0, reads: 0, bytes: 0 };
		let watching = false;
		let waiting = true;
		let notified = false;
		let offset = 0;
		let next = 0;
		const wake = () => {
			wakeups.push(current);
			current = { frames: 0, reads: 0, bytes: 0 };
		};
		const native = (callback: unknown) =>
			typeof callback === "function" &&
			Function.prototype.toString.call(callback).includes("[native code]");

		const read = Readable.prototype.read;
		Readable.prototype.read = function observed(this: Readable, size?: number) {
			const got = read.call(this, size) as Buffer | null;
			if (watching && this instanceof Http2ServerRequest) {
				if (size === 0) {
					if (this.readableLength === 0) {
						if (notified) notified = false;
						else waiting = true;
					}
				} else if (got !== null) {
					current.reads += 1;
					current.bytes += got.length;
					offset += got.length;
					while (next < ends.length && (ends[next] as number) <= offset) {
						next += 1;
						current.frames += 1;
					}
				}
			}
			return got;
		};
		const proto = Http2ServerRequest.prototype as {
			emit: (event: string | symbol, ...args: unknown[]) => boolean;
		};
		const ownEmit = Object.hasOwn(proto, "emit");
		const emit = proto.emit;
		proto.emit = function observed(
			this: Http2ServerRequest,
			event: string | symbol,
			...args: unknown[]
		) {
			if (watching && event === "readable") {
				if (waiting) {
					waiting = false;
					wake();
				} else notified = true;
			}
			return emit.call(this, event, ...args);
		};
		const immediate = globalThis.setImmediate;
		globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) =>
			immediate(
				(...got: unknown[]) => {
					if (watching && native(callback)) wake();
					callback(...got);
				},
				...args,
			)) as unknown as typeof setImmediate;

		const before = harness.received.length;
		try {
			const outcome = await drive.drive(
				(name) => hello(name, "t"),
				[
					{
						until: () => {
							watching = true;
							return true;
						},
					},
					{ write: batch },
					{ until: () => harness.received.length >= before + count },
					{ end: true },
				],
			);
			expect(outcome.closed).toBe(true);
		} finally {
			watching = false;
			wake();
			Readable.prototype.read = read;
			if (ownEmit) proto.emit = emit;
			else delete (proto as { emit?: unknown }).emit;
			globalThis.setImmediate = immediate;
		}
		const got = harness.received.slice(before);
		expect(got.map((m) => (m.body.case === "logs" ? m.body.value.taskId : ""))).toEqual(
			Array.from({ length: count }, (_, i) => `t-${i}`),
		);
		expect(offset).toBe(batch.length);
		expect(next).toBe(count);
		const used = wakeups.filter((w) => w.reads > 0);
		expect(used.reduce((sum, w) => sum + w.reads, 0)).toBeGreaterThanOrEqual(2 * count);
		// 每次唤醒至多交出 64 条、读 64 KiB；读的次数随之有上限（头至多 65 次、载荷读完至多 64 次、读满一次的量至多 4 次、最后 1 次）。交满就让出，回来接着读。
		expect(Math.max(...used.map((w) => w.frames))).toBeLessThanOrEqual(64);
		expect(Math.max(...used.map((w) => w.bytes))).toBeLessThanOrEqual(64 * 1024);
		expect(Math.max(...used.map((w) => w.reads))).toBeLessThanOrEqual(2 * 64 + 4 + 2);
		expect(used.filter((w) => w.frames > 0).length).toBeGreaterThanOrEqual(Math.ceil(count / 64));
	});
});
