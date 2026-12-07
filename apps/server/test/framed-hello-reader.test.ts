import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it, vi } from "vitest";
import {
	FramedHelloReader,
	helloSizeRefusal,
	isHandshakeViolation,
	type ReaderViolation,
} from "../src/gateway/framed-hello-reader.js";

const READ_MAX = 1000;
const HELLO_MAX = 600;

function frame(size: number, declared = size): Buffer {
	const bytes = Buffer.alloc(5 + size);
	bytes.writeUInt32BE(declared, 1);
	return bytes;
}

function source(...parts: Buffer[]): AsyncGenerator<Uint8Array> {
	return (async function* () {
		for (const part of parts) yield part;
	})();
}

interface Setup {
	queued: number;
	charged: number[];
	begun: number[];
	violations: ReaderViolation[];
	admitted: number[];
	releaseAdmit: () => void;
	reader: FramedHelloReader;
}

function setup(
	body: AsyncIterable<Uint8Array>,
	options: { chargeOk?: () => boolean; admit?: (size: number) => Promise<void> } = {},
): Setup {
	const state = {
		queued: 0,
		charged: [] as number[],
		begun: [] as number[],
		violations: [] as ReaderViolation[],
		admitted: [] as number[],
		releaseAdmit: () => {},
	};
	const reader = new FramedHelloReader({
		source: () => body,
		readMaxBytes: READ_MAX,
		helloMaxBytes: HELLO_MAX,
		tooLargeMessage: (size, limit) =>
			`message size ${size} is larger than configured readMaxBytes ${limit}`,
		helloTooLargeMessage: "too large",
		begin: (declared) => {
			state.begun.push(declared);
			return true;
		},
		charge: (bytes) => {
			state.charged.push(bytes);
			return options.chargeOk?.() ?? true;
		},
		admit:
			options.admit ??
			((size) => {
				state.admitted.push(size);
				return new Promise<void>((resolve) => {
					state.releaseAdmit = resolve;
				});
			}),
		queuedBytes: () => state.queued,
		onViolation: (point) => state.violations.push(point),
		onBudgetRefused: () => new ConnectError("busy", Code.Unavailable),
	});
	return Object.assign(state, { reader }) as Setup;
}

const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe("握手的第一条消息只被交出一次", () => {
	it("消息分几块到达：交出的内容恰好是整条消息", async () => {
		const whole = frame(300);
		const s = setup(source(whole.subarray(0, 3), whole.subarray(3, 100), whole.subarray(100)));
		const delivered: number[] = [];
		const run = (async () => {
			for await (const chunk of s.reader.iterator()) delivered.push(chunk.length);
		})();
		await settle();
		expect(s.reader.state).toBe("waiting-for-slot");
		expect(s.admitted).toEqual([300]);
		expect(delivered).toEqual([3, 97]);
		s.releaseAdmit();
		await settle();
		expect(s.reader.state).toBe("decoding");
		expect(delivered).toEqual([3, 97, 205]);
		expect(s.reader.deliveredBytes).toBe(whole.length);
		expect(s.reader.markAuthenticated()).toBe(true);
		await run;
		expect(s.violations).toEqual([]);
	});

	it("长度为零的消息也只交出前缀", async () => {
		const s = setup(source(frame(0)));
		const run = (async () => {
			for await (const _ of s.reader.iterator());
		})();
		await settle();
		expect(s.admitted).toEqual([0]);
		s.releaseAdmit();
		await settle();
		expect(s.reader.deliveredBytes).toBe(5);
		expect(s.reader.markAuthenticated()).toBe(true);
		await run;
	});

	it("认证之后其余的内容照常交出", async () => {
		const s = setup(source(frame(10), Buffer.from([1, 2, 3])));
		const delivered: number[] = [];
		const run = (async () => {
			for await (const chunk of s.reader.iterator()) delivered.push(chunk.length);
		})();
		await settle();
		s.releaseAdmit();
		await settle();
		expect(s.reader.markAuthenticated()).toBe(true);
		await run;
		expect(delivered).toEqual([15, 3]);
	});
});

describe("无效的握手被拒绝", () => {
	it("同一块里多出的内容：发现于这一块，没有交出任何内容", async () => {
		const s = setup(source(Buffer.concat([frame(20), Buffer.from([7])])));
		const delivered: number[] = [];
		const error = await (async () => {
			for await (const chunk of s.reader.iterator()) delivered.push(chunk.length);
		})().catch((e: unknown) => e);
		expect(isHandshakeViolation(error)).toBe(true);
		expect((error as ConnectError).code).toBe(Code.Aborted);
		expect(s.violations).toEqual(["same-chunk"]);
		expect(s.reader.violation).toBe("same-chunk");
		expect(delivered).toEqual([]);
		expect(s.admitted).toEqual([]);
	});

	it("等待期间又到了内容：被发现，没有交出最后一块", async () => {
		const s = setup(source(frame(20)));
		const delivered: number[] = [];
		const run = (async () => {
			for await (const chunk of s.reader.iterator()) delivered.push(chunk.length);
		})().catch((e: unknown) => e);
		await settle();
		expect(s.violations).toEqual([]);
		s.queued = 3;
		s.releaseAdmit();
		const error = await run;
		expect(isHandshakeViolation(error)).toBe(true);
		expect(s.violations).toEqual(["while-waiting"]);
		expect(delivered).toEqual([]);
		expect(s.reader.markAuthenticated()).toBe(false);
	});

	it("认证通过的那一刻多出内容：发现于这一刻，不能继续", async () => {
		const s = setup(source(frame(20)));
		const run = (async () => {
			for await (const _ of s.reader.iterator());
		})().catch((e: unknown) => e);
		await settle();
		s.releaseAdmit();
		await settle();
		expect(s.violations).toEqual([]);
		expect(s.reader.state).toBe("decoding");
		s.queued = 1;
		expect(s.reader.markAuthenticated()).toBe(false);
		expect(s.violations).toEqual(["at-authenticated"]);
		expect(s.reader.state).toBe("closed");
		await run;
	});

	it("同一个违规只通知一次", async () => {
		const s = setup(source(frame(20)));
		const run = (async () => {
			for await (const _ of s.reader.iterator());
		})().catch((e: unknown) => e);
		await settle();
		s.releaseAdmit();
		await settle();
		s.queued = 1;
		s.reader.markAuthenticated();
		s.reader.markAuthenticated();
		await run;
		expect(s.violations).toHaveLength(1);
	});
});

describe("太大的握手被明确拒绝", () => {
	it("太大的握手按声明的大小分别以 resource_exhausted 或 failed_precondition 拒绝，只读到前缀", async () => {
		const prefixOnly = (declared: number) => frame(0, declared).subarray(0, 5);
		const old = setup(source(prefixOnly(READ_MAX + 1)));
		const oldError = await (async () => {
			for await (const _ of old.reader.iterator());
		})().catch((e: unknown) => e);
		expect(helloSizeRefusal(oldError)).toEqual({ size: READ_MAX + 1, limit: READ_MAX });
		expect((oldError as ConnectError).code).toBe(Code.ResourceExhausted);
		expect(old.charged).toEqual([]);

		const between = setup(source(prefixOnly(HELLO_MAX + 1)));
		const betweenError = await (async () => {
			for await (const _ of between.reader.iterator());
		})().catch((e: unknown) => e);
		expect((betweenError as ConnectError).code).toBe(Code.FailedPrecondition);
		expect((betweenError as ConnectError).rawMessage).toBe("too large");
		expect(between.charged).toEqual([]);
		expect(between.admitted).toEqual([]);
	});

	it("恰好等于上限的握手被接收", async () => {
		const s = setup(source(frame(HELLO_MAX)));
		const run = (async () => {
			for await (const _ of s.reader.iterator());
		})();
		await settle();
		expect(s.admitted).toEqual([HELLO_MAX]);
		s.releaseAdmit();
		await settle();
		expect(s.reader.markAuthenticated()).toBe(true);
		await run;
	});

	it("前缀跨块也按声明的大小拒绝", async () => {
		const bad = frame(0, HELLO_MAX + 1);
		const s = setup(source(bad.subarray(0, 2), bad.subarray(2, 5)));
		const error = await (async () => {
			for await (const _ of s.reader.iterator());
		})().catch((e: unknown) => e);
		expect((error as ConnectError).code).toBe(Code.FailedPrecondition);
	});
});

describe("繁忙时的握手被拒绝而不是被卡住", () => {
	it("控制面繁忙时握手以繁忙结束", async () => {
		const s = setup(source(frame(50)), { chargeOk: () => false });
		const error = await (async () => {
			for await (const _ of s.reader.iterator());
		})().catch((e: unknown) => e);
		expect((error as ConnectError).code).toBe(Code.Unavailable);
		expect(s.admitted).toEqual([]);
	});

	it("握手还没被受理时流被关掉：不再交出任何字节", async () => {
		const s = setup(source(frame(50)));
		const delivered: number[] = [];
		const run = (async () => {
			for await (const chunk of s.reader.iterator()) delivered.push(chunk.length);
		})();
		await settle();
		s.reader.close();
		s.releaseAdmit();
		await run;
		expect(delivered).toEqual([]);
		expect(s.reader.state).toBe("closed");
	});

	it("握手被拒绝时错误原样结束这条流", async () => {
		const admit = vi.fn(async () => {
			throw new ConnectError("busy", Code.Unavailable);
		});
		const s = setup(source(frame(50)), { admit });
		const error = await (async () => {
			for await (const _ of s.reader.iterator());
		})().catch((e: unknown) => e);
		expect((error as ConnectError).code).toBe(Code.Unavailable);
	});
});
