import { Code } from "@connectrpc/connect";
import { afterEach, describe, expect, it } from "vitest";
import { HELLO_TOO_LARGE_MESSAGE } from "../src/gateway/busy-message.js";
import { eventually } from "./support/eventually.js";
import { frame, hello, message, settle, setup } from "./support/handshake-harness.js";

const BUSY = "控制面暂时繁忙，请稍后重试";

describe("握手遇到繁忙", () => {
	let current: ReturnType<typeof setup> | undefined;
	const use = (made: ReturnType<typeof setup>) => {
		current = made;
		return made;
	};
	afterEach(async () => {
		await current?.close();
		current = undefined;
	});

	it("繁忙时正常大小的握手仍能完成", async () => {
		const t = use(setup({ slots: 2, reservedSmall: 1 }));
		await t.start();
		const blocked = [
			t.open("127.0.0.1", hello("a1", "hold-1")),
			t.open("127.0.0.1", hello("a2", "hold-2")),
		];
		await eventually(() => expect(t.calls).toEqual(["hold-1", "hold-2"]));
		const next = t.open("127.0.0.1", hello("a3", "go-3"));
		await settle();
		expect(t.calls).toEqual(["hold-1", "hold-2"]);
		await eventually(() => expect(t.calls).toContain("go-3"), 3000);
		await eventually(() => expect(t.online).toHaveLength(1));
		for (const one of blocked) {
			const status = await one.status;
			expect(status?.code).toBe(String(Code.Unavailable));
			expect(status?.message).toBe(BUSY);
		}
		next.request.close();
	});

	it("繁忙时不同客户端仍能完成握手", async () => {
		const t = use(setup({ slots: 2, reservedSmall: 1 }));
		await t.start();
		t.open("127.0.0.1", hello("a1", "hold-1"));
		t.open("127.0.0.1", hello("a2", "hold-2"));
		await eventually(() => expect(t.calls).toEqual(["hold-1", "hold-2"]));
		t.open("127.0.0.1", hello("a3", "go-a"));
		t.open("::1", hello("b1", "go-b"));
		await eventually(() => expect(t.calls).toHaveLength(4));
		expect(t.calls.slice(2)).toEqual(["go-b", "go-a"]);
	});

	it("繁忙缓解后握手可以继续", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		t.open("127.0.0.1", hello("a1", "hold-1"));
		await eventually(() => expect(t.calls).toEqual(["hold-1"]));
		t.open("127.0.0.1", hello("a2", "go-2"));
		await settle();
		expect(t.calls).toEqual(["hold-1"]);
		t.holds.get("hold-1")?.();
		await eventually(() => expect(t.calls).toEqual(["hold-1", "go-2"]));
		await eventually(() => expect(t.online).toHaveLength(2));
	});

	it("超时后新的握手可以完成", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const stuck = t.open("127.0.0.1", hello("a1", "hold-1"));
		const status = await stuck.status;
		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(BUSY);
		t.open("127.0.0.1", hello("a2", "go-2"));
		await eventually(() => expect(t.online).toHaveLength(1));
	});

	it("太大的握手被明确拒绝，繁忙时的握手仍可重试", async () => {
		const small = 1000;
		const t = use(
			setup({
				slots: 1,
				reservedSmall: 0,
				budget: {
					sharedBytes: 48 * small + 500,
					floorBytes: 0,
					smallMessageBytes: 64 * 1024,
					perSourceBytes: 48 * small * 2,
				},
			}),
		);
		await t.start();
		const tooLarge = t.open("127.0.0.1", frame(new Uint8Array(0), 48 * small * 2).subarray(0, 5));
		const refused = await tooLarge.status;
		expect(refused?.code).toBe(String(Code.FailedPrecondition));
		expect(refused?.message).toBe(HELLO_TOO_LARGE_MESSAGE);
		const pad = (name: string, token: string) => {
			const base = hello(name, token);
			return hello(name, token, "x".repeat(small - (base.length - 5) - 3));
		};
		const holder = t.open("127.0.0.1", pad("a1", "hold-1"));
		await eventually(() => expect(t.calls).toEqual(["hold-1"]));
		const retry = t.open("::1", pad("b1", "go-b"));
		const busy = await retry.status;
		expect(busy?.code).toBe(String(Code.Unavailable));
		expect(busy?.message).toBe(BUSY);
		holder.request.close();
		await eventually(async () => {
			const again = t.open("::1", pad("b1", "go-c"));
			again.request.close();
			expect(t.calls).toContain("go-c");
		}, 4000);
	});

	it("无效的握手被拒绝", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		t.open("127.0.0.1", Buffer.concat([hello("a1", "go-1"), Buffer.from([1])]));
		await settle();
		expect(t.calls).toEqual([]);
		t.open("127.0.0.1", hello("a2", "hold-2"));
		await eventually(() => expect(t.calls).toEqual(["hold-2"]));
		const waiting = t.open("127.0.0.1", hello("a3", "go-3"));
		await settle();
		waiting.request.write(Buffer.from([1, 2, 3]));
		await settle();
		t.holds.get("hold-2")?.();
		await eventually(() => expect(t.online).toHaveLength(1));
		await settle();
		expect(t.calls).toEqual(["hold-2"]);
		const later = t.open("::1", hello("a4", "hold-4"));
		await eventually(() => expect(t.calls).toEqual(["hold-2", "hold-4"]));
		later.request.write(Buffer.from([9]));
		await settle();
		t.holds.get("hold-4")?.();
		await settle();
		expect(t.online).toHaveLength(1);
		expect(t.hub.attach).toHaveBeenCalledTimes(1);
	});

	it("认证后较大的合法消息照常收下", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const client = t.open("127.0.0.1", hello("a1", "go-1"));
		await eventually(() => expect(t.online).toHaveLength(1));
		const line = { seq: 1n, text: "x".repeat(60_000) };
		const logs = frame(
			message({
				body: {
					case: "logs",
					value: { taskId: "t", attempt: 1, lines: Array.from({ length: 30 }, () => line) },
				},
			}),
		);
		expect(logs.length).toBeGreaterThan(1024 * 1024);
		client.request.write(logs);
		await eventually(() => expect(t.messages).toEqual([30]));
	});
});
