// 网关收到的消息里，已知的字段照常保留，不认识的字段不保留。
import { afterEach, describe, expect, it } from "vitest";
import { eventually } from "./support/eventually.js";
import { frame, hello, message, setup } from "./support/handshake-harness.js";

const unknownField = Buffer.from([0xb8, 0x3e, 0x01]);

describe("网关解码收到的消息", () => {
	let current: ReturnType<typeof setup> | undefined;
	afterEach(async () => {
		await current?.close();
		current = undefined;
	});

	it("已知的字段保留，不认识的字段丢弃", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		const first = hello("a1", "go-1");
		const withUnknown = (body: Buffer) => frame(Buffer.concat([body.subarray(5), unknownField]));
		const client = t.open("127.0.0.1", withUnknown(first));
		await eventually(() => expect(t.online).toHaveLength(1));
		const heartbeat = message({
			body: {
				case: "heartbeat",
				value: { monotonicMs: 2n, runningTasks: [{ taskId: "t1", attempt: 3, started: true }] },
			},
		});
		client.request.write(frame(Buffer.concat([heartbeat, unknownField])));
		await eventually(() => expect(t.received).toHaveLength(1));
		const [got] = t.received;
		expect(got?.body.case).toBe("heartbeat");
		if (got?.body.case !== "heartbeat") return;
		expect(got.body.value.runningTasks).toMatchObject([
			{ taskId: "t1", attempt: 3, started: true },
		]);
		expect(got.body.value.monotonicMs).toBe(2n);
		expect(got.$unknown).toBeUndefined();
	});
});
