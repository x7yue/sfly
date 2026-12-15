// 握手没完成的原因要分得清（#1358）：认证名额满与解码的内存预算不够都回「控制面暂时繁忙」，
// 但它们是两回事，`HandshakeRefusal` 上分开记，日志里才看得出是哪一处。
import { Code } from "@connectrpc/connect";
import { afterEach, describe, expect, it } from "vitest";
import { HANDSHAKE_BUSY_MESSAGE } from "../src/db/engine-waits.js";
import { hello, setup } from "./support/handshake-harness.js";

describe("握手没完成的原因", () => {
	let current: ReturnType<typeof setup> | undefined;
	const use = (made: ReturnType<typeof setup>) => {
		current = made;
		return made;
	};
	afterEach(async () => {
		await current?.close();
		current = undefined;
	});

	it("认证名额满：第 5 条握手被拒，原因记 auth_slots_full", async () => {
		// 控制面的默认名额是 4 个：占住 4 个之后第 5 条一进来就被拒，不排队。
		const t = use(setup({ slots: 4, reservedSmall: 1 }));
		await t.start();
		const tickets = Array.from({ length: 4 }, () => t.slots.gate.place());
		expect(tickets.filter((ticket) => ticket !== undefined)).toHaveLength(4);
		const client = t.open("127.0.0.1", hello("fifth", "go-5"));
		const status = await client.status;
		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(HANDSHAKE_BUSY_MESSAGE);
		expect(t.refusals.map((r) => r.reason)).toEqual(["auth_slots_full"]);
		for (const ticket of tickets) ticket?.settle();
	});

	it("解码预算不够：原因仍是 connection_budget_full", async () => {
		const payload = hello("budget", "go-b");
		const declared = payload.length - 5; // gRPC 帧头之外的 Hello
		const t = use(
			setup({
				budget: {
					floorBytes: 0,
					smallMessageBytes: 64 * 1024,
					perSourceBytes: declared * 48 + 100_000,
					// 读流占掉 Hello 自己的字节以后只剩 50 字节：解码按 48 倍预留时会不够。
					sharedBytes: payload.length + 50,
				},
			}),
		);
		await t.start();
		const client = t.open("127.0.0.1", payload);
		const status = await client.status;
		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(HANDSHAKE_BUSY_MESSAGE);
		expect(t.refusals.map((r) => r.reason)).toEqual(["connection_budget_full"]);
	});
});
