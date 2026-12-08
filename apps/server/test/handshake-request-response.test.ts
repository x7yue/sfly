import http2 from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { HANDSHAKE_BUSY_MESSAGE } from "../src/db/engine-waits.js";
import { eventually } from "./support/eventually.js";
import { flush, startFixture } from "./support/h2c-handshake.js";

const HELLO_BYTES = 40;
const CANCEL = http2.constants.NGHTTP2_CANCEL;

const frame = (size: number): Buffer => {
	const bytes = Buffer.alloc(5 + size);
	bytes.writeUInt32BE(size, 1);
	return bytes;
};

describe("握手结束时流上实际发生的事", () => {
	let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
	afterEach(async () => {
		await fixture?.close();
		fixture = undefined;
	});

	it("还没有发出响应头：客户端读到繁忙，结束只通知一次", async () => {
		fixture = await startFixture({ requestMs: 80 });
		const client = fixture.openHello();
		await eventually(() => expect(client.status).toBeDefined());

		expect(client.status).toBe("14");
		expect(client.message).toBe(HANDSHAKE_BUSY_MESSAGE);
		const { seen } = fixture;
		expect(seen.finalized).toEqual([
			{ source: "127.0.0.1", reason: "expired", response: "unavailable-written" },
		]);
		expect(seen.refused).toEqual(["request_expired"]);
		expect(seen.request?.signal.aborted).toBe(true);
	});

	it("响应头已经发出：只能关掉这条流，不声称已经回了繁忙", async () => {
		fixture = await startFixture({
			requestMs: 80,
			onStream: (_req, res) => {
				res.writeHead(200, { "content-type": "application/grpc" });
				flush(res);
			},
		});
		const client = fixture.openHello();
		await eventually(() => expect(client.closed).toBe(true));

		expect(client.status).toBeUndefined();
		expect(client.rst).toBe(CANCEL);
		const { seen } = fixture;
		expect(seen.finalized.map((f) => [f.reason, f.response])).toEqual([
			["expired", "stream-closed"],
		]);
		expect(seen.refused).toEqual(["request_expired"]);
	});

	it("流已经关了时不再写", async () => {
		fixture = await startFixture({ idle: true });
		const { seen } = fixture;
		fixture.openHello();
		await eventually(() => expect(seen.request).toBeDefined());

		seen.req?.stream.destroy();
		seen.request?.finalize("expired", "request_expired");

		expect(seen.finalized.map((f) => [f.reason, f.response])).toEqual([
			["expired", "already-gone"],
		]);
		expect(seen.refused).toEqual([]);
		expect(seen.request?.signal.aborted).toBe(true);
	});

	it("响应写不出去时关闭这条流", async () => {
		fixture = await startFixture({
			requestMs: 80,
			onStream: (_req, res) => {
				res.writeHead = () => {
					throw new Error("write failed");
				};
			},
		});
		const client = fixture.openHello();
		await eventually(() => expect(client.closed).toBe(true));

		expect(client.status).toBeUndefined();
		expect(client.rst).toBe(CANCEL);
		const { seen } = fixture;
		expect(seen.finalized.map((f) => [f.reason, f.response])).toEqual([
			["expired", "write-failed"],
		]);
		expect(seen.refused).toEqual(["request_expired"]);
		expect(seen.request?.signal.aborted).toBe(true);
	});

	it("同时到来的多个结束原因只处理一次", async () => {
		fixture = await startFixture({ idle: true });
		const { seen } = fixture;
		const client = fixture.openHello();
		await eventually(() => expect(seen.request).toBeDefined());

		seen.request?.finalize("expired", "request_expired");
		seen.request?.finalize("violation");
		seen.request?.finalize("closed");
		await eventually(() => expect(client.closed).toBe(true));

		expect(seen.finalized).toHaveLength(1);
		expect(seen.refused).toEqual(["request_expired"]);
		expect(seen.rejected).toBe(0);
	});

	describe("认证通过的时刻", () => {
		const reachDecoding = async (now: () => number, grantAt: number) => {
			fixture = await startFixture({ now, grantDeadlineAt: () => grantAt, requestMs: 5000 });
			const { seen } = fixture;
			const { stream } = fixture.openHello();
			stream.write(frame(HELLO_BYTES));
			await eventually(() => expect(seen.request?.reader.state).toBe("waiting-for-slot"));
			seen.grant?.();
			await eventually(() => expect(seen.request?.reader.state).toBe("decoding"));
			return seen;
		};

		it("认证到期时才通过的握手不被放行", async () => {
			let t = 1000;
			const seen = await reachDecoding(() => t, 3000);
			t = 3000;
			expect(seen.request?.markAuthenticated()).toBe(false);
			expect(seen.refused).toEqual(["auth_expired"]);
			expect(seen.finalized.map((f) => f.reason)).toEqual(["expired"]);
			expect(seen.request?.authenticated).toBe(false);
		});

		it("认证到期前通过的握手被放行", async () => {
			let t = 1000;
			const seen = await reachDecoding(() => t, 3000);
			t = 2999;
			expect(seen.request?.markAuthenticated()).toBe(true);
			expect(seen.refused).toEqual([]);
			expect(seen.finalized).toEqual([]);
		});

		it("请求到期时才通过的握手不被放行", async () => {
			let t = 1000;
			const seen = await reachDecoding(() => t, 1_000_000);
			t = 1000 + 5000;
			expect(seen.request?.markAuthenticated()).toBe(false);
			expect(seen.refused).toEqual(["request_expired"]);
		});
	});

	it("认证通过后这条流继续", async () => {
		fixture = await startFixture();
		const { seen } = fixture;
		const { stream } = fixture.openHello();
		stream.write(frame(HELLO_BYTES));
		await eventually(() => expect(seen.request?.reader.state).toBe("waiting-for-slot"));
		seen.grant?.();
		await eventually(() => expect(seen.request?.reader.state).toBe("decoding"));
		seen.request?.beginAuth();
		expect(seen.request?.signal.aborted).toBe(false);

		expect(seen.request?.markAuthenticated()).toBe(true);

		expect(seen.request?.signal.aborted).toBe(true);
		expect(seen.request?.settled).toBe(false);
		expect(seen.finalized).toEqual([]);
	});

	it("认证失败后认证过程结束", async () => {
		fixture = await startFixture({ idle: true });
		const { seen } = fixture;
		fixture.openHello();
		await eventually(() => expect(seen.request).toBeDefined());
		seen.request?.beginAuth();
		expect(seen.request?.signal.aborted).toBe(false);
		seen.request?.endAuth();
		expect(seen.request?.signal.aborted).toBe(true);
	});

	describe("响应的写入", () => {
		it("握手已经回复了这条流：连接库随后的写入失败不再算新的失败", async () => {
			fixture = await startFixture({ requestMs: 80 });
			const client = fixture.openHello();
			await eventually(() => expect(client.status).toBeDefined());

			await expect(
				fixture.seen.request?.deliver(async () => {
					throw new Error("late write");
				}),
			).resolves.toBeUndefined();
		});

		it("写入进行中握手回复了这条流：写入随后失败也不再算新的失败", async () => {
			fixture = await startFixture({ requestMs: 80, idle: true });
			const client = fixture.openHello();
			await eventually(() => expect(fixture?.seen.request).toBeDefined());

			await expect(
				fixture.seen.request?.deliver(async () => {
					await eventually(() => expect(client.status).toBeDefined());
					throw new Error("late write");
				}),
			).resolves.toBeUndefined();
		});

		it("握手因无效被拒绝之后，连接库的写入不再执行，拒绝只通知一次", async () => {
			fixture = await startFixture({ idle: true });
			const { seen } = fixture;
			const client = fixture.openHello();
			await eventually(() => expect(seen.request).toBeDefined());
			seen.request?.finalize("violation");
			await eventually(() => expect(client.closed).toBe(true));

			let writes = 0;
			await expect(
				seen.request?.deliver(async () => {
					writes += 1;
					throw new Error("late write");
				}),
			).resolves.toBeUndefined();
			expect(writes).toBe(0);
			expect(seen.rejected).toBe(1);
			expect(seen.finalized.map((f) => [f.reason, f.response])).toEqual([
				["violation", "stream-closed"],
			]);
		});

		it("这条流已经关闭之后，连接库的写入不再执行，也不通知拒绝", async () => {
			fixture = await startFixture({ idle: true });
			const { seen } = fixture;
			const client = fixture.openHello();
			await eventually(() => expect(seen.request).toBeDefined());
			client.stream.close();
			await eventually(() => expect(seen.finalized).toHaveLength(1));

			let writes = 0;
			await expect(
				seen.request?.deliver(async () => {
					writes += 1;
					throw new Error("late write");
				}),
			).resolves.toBeUndefined();
			expect(writes).toBe(0);
			expect(seen.rejected).toBe(0);
			expect(seen.finalized.map((f) => [f.reason, f.response])).toEqual([
				["closed", "already-gone"],
			]);
		});

		it("握手还没有回复：连接库的写入失败原样抛出", async () => {
			fixture = await startFixture({ idle: true });
			fixture.openHello();
			await eventually(() => expect(fixture?.seen.request).toBeDefined());

			await expect(
				fixture.seen.request?.deliver(async () => {
					throw new Error("write failed");
				}),
			).rejects.toThrow("write failed");
		});
	});
});
