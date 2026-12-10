// 认证之后入站字节的可见结局：同样的字节分别喂给网关和只有连接库的参照路径，流的状态、说明文字、处理器收到的消息、
// 会话循环里记下的错误都要一致（标志位、截断、边界、各类入站帧）。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	connectTarget,
	type DriveTarget,
	type Outcome,
	type Step,
} from "./support/envelope-diff.js";
import { frame, hello, message, setup } from "./support/handshake-harness.js";
import { type ReferenceGateway, startReferenceGateway } from "./support/reference-gateway.js";

const LIMIT = 64 * 1024;

const heartbeat = () => frame(message({ body: { case: "heartbeat", value: {} } }));

/** 一个字段号未知的字段：解出来没有 body，总长恰好是 `total` 字节。 */
function unknownPayload(total: number): Buffer {
	const tag = Buffer.from([0xc2, 0x3e]);
	let lengthBytes = 1;
	for (;;) {
		const data = total - tag.length - lengthBytes;
		const needed = data < 128 ? 1 : data < 16384 ? 2 : 3;
		if (needed === lengthBytes) {
			const varint: number[] = [];
			let rest = data;
			while (rest >= 128) {
				varint.push((rest & 0x7f) | 0x80);
				rest >>>= 7;
			}
			varint.push(rest);
			return Buffer.concat([tag, Buffer.from(varint), Buffer.alloc(data, 7)]);
		}
		lengthBytes = needed;
	}
}

function withFlag(bytes: Buffer, flag: number): Buffer {
	const copy = Buffer.from(bytes);
	copy[0] = flag;
	return copy;
}

describe("认证之后入站字节的结局与只有连接库的参照路径一致", () => {
	const harness = setup({ readMaxBytes: LIMIT });
	let reference: ReferenceGateway;
	let real: ReturnType<typeof connectTarget>;
	let ref: ReturnType<typeof connectTarget>;

	beforeAll(async () => {
		const gateway = await harness.start();
		reference = await startReferenceGateway(LIMIT);
		const realTarget: DriveTarget = {
			port: Number(new URL(gateway.url).port),
			handled: () => harness.received.map((m) => m.body.case ?? "empty"),
			errors: () => harness.errors,
		};
		real = connectTarget(realTarget);
		ref = connectTarget({
			port: Number(new URL(reference.url).port),
			handled: () => reference.received,
			errors: () => reference.errors,
		});
	});
	afterAll(async () => {
		real.close();
		ref.close();
		await harness.close();
		await reference.close();
	});

	const both = async (steps: Step[]): Promise<{ real: Outcome; ref: Outcome }> => {
		const a = await real.drive((name) => hello(name, "t"), steps);
		const b = await ref.drive((name) => hello(name, "t"), steps);
		return { real: a, ref: b };
	};
	const same = async (steps: Step[]): Promise<Outcome> => {
		const got = await both(steps);
		expect(got.real).toEqual(got.ref);
		return got.real;
	};

	describe("各类入站帧", () => {
		it("空消息、普通消息、没有 body 的消息、认证后再出现的握手消息都照常收", async () => {
			const out = await same([
				{ write: frame(Buffer.alloc(0)) },
				{ write: heartbeat() },
				{ write: frame(unknownPayload(40)) },
				{ write: hello("again", "t") },
				{ end: true },
			]);
			expect(out.handled).toEqual(["empty", "heartbeat", "empty", "hello"]);
			expect(out.errors).toEqual([]);
			expect(out.closed).toBe(true);
		});

		it("解不出来的消息：记一条错误、这条流结束，之后的帧不再处理", async () => {
			const out = await same([
				{ write: heartbeat() },
				{ write: frame(Buffer.from([0xff, 0xff, 0xff])) },
				{ wait: 30 },
				{ write: heartbeat() },
				{ end: true },
			]);
			expect(out.handled).toEqual(["heartbeat"]);
			expect(out.errors).toHaveLength(1);
			expect(out.closed).toBe(true);
		});

		it("大帧（跨多个传输块）之后的小帧照常收", async () => {
			const out = await same([
				{ write: frame(unknownPayload(LIMIT - 100)) },
				{ write: heartbeat() },
				{ end: true },
			]);
			expect(out.handled).toEqual(["empty", "heartbeat"]);
		});
	});

	describe("长度上限", () => {
		it("正好等于上限的一条照常收，多一个字节的被拒（同一状态和说明）", async () => {
			const ok = await same([{ write: frame(unknownPayload(LIMIT)) }, { end: true }]);
			expect(ok.handled).toEqual(["empty"]);
			const over = Buffer.alloc(5);
			over.writeUInt32BE(LIMIT + 1, 1);
			const refused = await same([{ write: over }]);
			expect(refused.status).toBe("8");
			expect(refused.message).toContain(`message size ${LIMIT + 1} is larger`);
			expect(refused.handled).toEqual([]);
		});
	});

	describe("标志字节", () => {
		it("256 个标志字节：库接受的照常收，拒绝的同一结局，后面的帧不再处理", async () => {
			const accepted: number[] = [];
			const rejected: number[] = [];
			for (let flag = 0; flag < 256; flag++) {
				const out = await same([
					{ write: withFlag(heartbeat(), flag) },
					{ wait: 10 },
					{ write: heartbeat() },
					{ end: true },
				]);
				if (out.handled.length === 2) accepted.push(flag);
				else rejected.push(flag);
			}
			// 压缩位置位的被拒；标志是 0 的照常收。
			expect(accepted).toContain(0);
			expect(rejected).toContain(1);
			expect(accepted.length + rejected.length).toBe(256);
		}, 120_000);

		it("压缩位置位：信封只到一半就断流，和收齐之后，各自与参照路径一致", async () => {
			const whole = withFlag(heartbeat(), 1);
			const half = whole.subarray(0, whole.length - 1);
			const cut = await same([{ write: half }, { end: true }]);
			const full = await same([{ write: whole }, { end: true }]);
			expect(cut.errors).not.toEqual(full.errors);
		});
	});

	describe("截断出口", () => {
		it("信封边界上正常结束：没有错误", async () => {
			const out = await same([{ write: heartbeat() }, { end: true }]);
			expect(out.errors).toEqual([]);
			expect(out.handled).toEqual(["heartbeat"]);
		});

		it("没有任何字节就结束：没有错误", async () => {
			const out = await same([{ end: true }]);
			expect(out.errors).toEqual([]);
			expect(out.handled).toEqual([]);
		});

		for (const bytes of [1, 2, 3, 4]) {
			it(`头只到 ${bytes} 个字节就结束：同一个错误`, async () => {
				const out = await same([{ write: heartbeat().subarray(0, bytes) }, { end: true }]);
				expect(out.errors).toHaveLength(1);
				expect(out.handled).toEqual([]);
			});
		}

		it("头收齐、载荷不足就结束：同一个错误，前面收齐的帧照常处理", async () => {
			const whole = heartbeat();
			const out = await same([
				{ write: heartbeat() },
				{ write: whole.subarray(0, whole.length - 1) },
				{ end: true },
			]);
			expect(out.errors).toHaveLength(1);
			expect(out.handled).toEqual(["heartbeat"]);
		});

		it("头收齐、载荷一个字节也没到就结束：和边界上结束一样没有错误；到了一个字节再结束才报错", async () => {
			const header = Buffer.alloc(5);
			header.writeUInt32BE(LIMIT, 1);
			const none = await same([{ write: header }, { end: true }]);
			expect(none.errors).toEqual([]);
			const one = await same([{ write: Buffer.concat([header, Buffer.from([1])]) }, { end: true }]);
			expect(one.errors).toHaveLength(1);
		});

		it("半个头、半个载荷、取消：流都结束，处理器没有收到半条消息", async () => {
			const whole = frame(unknownPayload(20));
			for (const cut of [2, 7, whole.length - 1]) {
				const out = await same([{ write: whole.subarray(0, cut) }, { cancel: true }]);
				expect(out.handled).toEqual([]);
				expect(out.closed).toBe(true);
			}
		});
	});

	describe("帧边界", () => {
		const frames = () => [heartbeat(), frame(unknownPayload(30)), heartbeat()];
		const expected = ["heartbeat", "empty", "heartbeat"];

		it("整串一块到达", async () => {
			const out = await same([{ write: Buffer.concat(frames()) }, { end: true }]);
			expect(out.handled).toEqual(expected);
		});

		it("在每一个位置切成两块", async () => {
			const all = Buffer.concat(frames());
			for (let at = 1; at < all.length; at++) {
				const out = await same([
					{ write: all.subarray(0, at) },
					{ wait: 4 },
					{ write: all.subarray(at) },
					{ end: true },
				]);
				expect(out.handled).toEqual(expected);
			}
		}, 120_000);

		it("一个字节一块", async () => {
			const all = Buffer.concat(frames());
			const steps: Step[] = [];
			for (let i = 0; i < all.length; i++) steps.push({ write: all.subarray(i, i + 1) });
			steps.push({ end: true });
			const out = await same(steps);
			expect(out.handled).toEqual(expected);
		});

		it("前一帧的尾、整帧、下一帧的头在同一块", async () => {
			const [a, b, c] = frames() as [Buffer, Buffer, Buffer];
			const out = await same([
				{ write: a.subarray(0, 3) },
				{ wait: 4 },
				{ write: Buffer.concat([a.subarray(3), b, c.subarray(0, 4)]) },
				{ wait: 4 },
				{ write: c.subarray(4) },
				{ end: true },
			]);
			expect(out.handled).toEqual(expected);
		});

		it("一块里几百个背靠背的小帧：每个恰好处理一次", async () => {
			const many = Buffer.concat(Array.from({ length: 300 }, () => frame(Buffer.alloc(0))));
			const out = await same([{ write: many }, { end: true }]);
			expect(out.handled).toHaveLength(300);
		});
	});
});
