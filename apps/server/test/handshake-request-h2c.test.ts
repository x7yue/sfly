import type http2 from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { eventually } from "./support/eventually.js";
import { startFixture } from "./support/h2c-handshake.js";

const HELLO_BYTES = 40;

const frame = (size: number): Buffer => {
	const bytes = Buffer.alloc(5 + size);
	bytes.writeUInt32BE(size, 1);
	return bytes;
};

describe("真实连接上的握手", () => {
	let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
	afterEach(async () => {
		await fixture?.close();
		fixture = undefined;
	});
	const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
	const siblingContinues = async (
		sibling: { stream: http2.ClientHttp2Stream; echoed: Buffer[] },
		text: string,
	): Promise<void> => {
		const before = Buffer.concat(sibling.echoed).length;
		sibling.stream.write(text);
		await eventually(() => expect(Buffer.concat(sibling.echoed).length).toBe(before + text.length));
	};

	it("无效的握手被拒绝，已认证的连接不受影响（一）", async () => {
		fixture = await startFixture();
		const { seen } = fixture;
		const sibling = fixture.openSibling();
		const { stream } = fixture.openHello();
		stream.write(Buffer.concat([frame(HELLO_BYTES), Buffer.from([7, 7])]));
		await eventually(() => expect(seen.done).toBe(true));

		expect(seen.request?.reader.violation).toBe("same-chunk");
		expect(seen.delivered).toEqual([]);
		expect(seen.slotRequests).toBe(0);
		expect(seen.request?.reader.takenBytes).toBe(0);
		await siblingContinues(sibling, "still-alive");
	});

	it("无效的握手被拒绝，已认证的连接不受影响（二）", async () => {
		fixture = await startFixture();
		const { seen } = fixture;
		const sibling = fixture.openSibling();
		const { stream } = fixture.openHello();
		const whole = frame(HELLO_BYTES);
		stream.write(whole.subarray(0, 10));
		stream.write(whole.subarray(10));
		await eventually(() => expect(seen.request?.reader.state).toBe("waiting-for-slot"));
		const deliveredBeforeWait = sum(seen.delivered);
		expect(deliveredBeforeWait).toBeLessThan(whole.length);

		stream.write(Buffer.from([1, 2, 3]));
		await eventually(() => expect(seen.request?.reader.takenBytes).toBe(3));
		seen.grant?.();
		await eventually(() => expect(seen.done).toBe(true));

		expect(seen.request?.reader.violation).toBe("while-waiting");
		expect(sum(seen.delivered)).toBe(deliveredBeforeWait);
		expect(seen.request?.reader.takenBytes).toBe(3);
		expect(seen.request?.reader.deliveredBytes).toBe(deliveredBeforeWait);
		await siblingContinues(sibling, "still-alive");
	});

	it("无效的握手被拒绝，已认证的连接不受影响（三）", async () => {
		fixture = await startFixture();
		const { seen } = fixture;
		const sibling = fixture.openSibling();
		const { stream } = fixture.openHello();
		const whole = frame(HELLO_BYTES);
		stream.write(whole);
		await eventually(() => expect(seen.request?.reader.state).toBe("waiting-for-slot"));
		seen.grant?.();
		await eventually(() => expect(seen.request?.reader.state).toBe("decoding"));
		expect(sum(seen.delivered)).toBe(whole.length);

		stream.write(Buffer.from([9, 9]));
		await eventually(() => expect(seen.request?.reader.takenBytes).toBe(2));
		expect(seen.request?.markAuthenticated()).toBe(false);

		expect(seen.request?.reader.violation).toBe("at-authenticated");
		expect(seen.request?.reader.takenBytes).toBe(2);
		expect(sum(seen.delivered)).toBe(whole.length);
		await eventually(() => expect(seen.done).toBe(true));
		await siblingContinues(sibling, "still-alive");
	});

	it("正常的握手可以完成，之后的内容照常收下", async () => {
		fixture = await startFixture();
		const { seen } = fixture;
		const sibling = fixture.openSibling();
		const { stream } = fixture.openHello();
		const whole = frame(HELLO_BYTES);
		stream.write(whole);
		await eventually(() => expect(seen.request?.reader.state).toBe("waiting-for-slot"));
		seen.grant?.();
		await eventually(() => expect(seen.request?.reader.state).toBe("decoding"));
		expect(seen.request?.markAuthenticated()).toBe(true);
		stream.write(Buffer.from([5, 5, 5]));
		await eventually(() => expect(sum(seen.delivered)).toBe(whole.length + 3));
		expect(seen.request?.reader.violation).toBeUndefined();
		expect(seen.request?.reader.takenBytes).toBe(0);
		await siblingContinues(sibling, "still-alive");
	});
});
