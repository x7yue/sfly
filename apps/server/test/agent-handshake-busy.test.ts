import { Code } from "@connectrpc/connect";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthOutcome } from "../src/agents/agent-auth.js";
import { CheckedPool, withBorrowLimit } from "../src/db/transaction-context.js";
import { AGENT_MESSAGE_MAX_BYTES } from "../src/gateway/agent-gateway.js";
import { HELLO_TOO_LARGE_MESSAGE } from "../src/gateway/busy-message.js";
import { LOG_BATCH_TEXT_BYTES } from "../src/gateway/field-quota.js";
import { droppedLines } from "../src/gateway/storable.js";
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
		await eventually(() => expect(next.welcomed()).toBe(true));
		for (const one of blocked) {
			const status = await one.status;
			expect(status?.code).toBe(String(Code.Unavailable));
			expect(status?.message).toBe(BUSY);
			expect(one.welcomed()).toBe(false);
		}
		next.request.close();
	});

	it("繁忙时不同客户端仍能完成握手", async () => {
		const t = use(setup({ slots: 2, reservedSmall: 1 }));
		await t.start();
		t.open("127.0.0.1", hello("a1", "hold-1"));
		t.open("127.0.0.1", hello("a2", "hold-2"));
		await eventually(() => expect(t.calls).toEqual(["hold-1", "hold-2"]));
		const a = t.open("127.0.0.1", hello("a3", "go-a"));
		const b = t.open("::1", hello("b1", "go-b"));
		await eventually(() => expect(t.calls).toHaveLength(4));
		expect(t.calls.slice(2)).toEqual(["go-b", "go-a"]);
		await eventually(() => expect([a.welcomed(), b.welcomed()]).toEqual([true, true]));
	});

	it("繁忙缓解后握手可以继续", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const first = t.open("127.0.0.1", hello("a1", "hold-1"));
		await eventually(() => expect(t.calls).toEqual(["hold-1"]));
		const second = t.open("127.0.0.1", hello("a2", "go-2"));
		await settle();
		expect(t.calls).toEqual(["hold-1"]);
		expect(second.welcomed()).toBe(false);
		t.holds.get("hold-1")?.();
		await eventually(() => expect(t.calls).toEqual(["hold-1", "go-2"]));
		await eventually(() => expect(t.online).toHaveLength(2));
		await eventually(() => expect([first.welcomed(), second.welcomed()]).toEqual([true, true]));
	});

	it("超时后新的握手可以完成", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const stuck = t.open("127.0.0.1", hello("a1", "hold-1"));
		const status = await stuck.status;
		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(BUSY);
		await settle();
		expect(t.rejected).toEqual([]);
		expect(stuck.welcomed()).toBe(false);
		const next = t.open("127.0.0.1", hello("a2", "go-2"));
		await eventually(() => expect(t.online).toHaveLength(1));
		await eventually(() => expect(next.welcomed()).toBe(true));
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
		const stillTooLarge = t.open("::1", frame(new Uint8Array(0), 48 * small * 2).subarray(0, 5));
		const permanent = await stillTooLarge.status;
		expect(permanent?.code).toBe(String(Code.FailedPrecondition));
		expect(permanent?.message).toBe(HELLO_TOO_LARGE_MESSAGE);
		expect(t.online).toHaveLength(0);
		holder.request.close();
		await eventually(async () => {
			const again = t.open("::1", pad("b1", "go-c"));
			await eventually(() => expect(again.welcomed()).toBe(true), 1000);
			again.request.close();
		}, 4000);
		expect(t.calls).toContain("go-c");
		expect(t.online).toHaveLength(1);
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

	it("数据库繁忙时新的握手立刻得到繁忙的回应", async () => {
		const pool = new CheckedPool({ max: 1, connectionString: "postgres://127.0.0.1:1/none" });
		const connect = vi.spyOn(pg.Pool.prototype, "connect");
		const t = use(
			setup({
				slots: 2,
				reservedSmall: 1,
				authenticate: async (_token, _name, context) => {
					await withBorrowLimit(500, () => pool.connect(), context?.gate);
					return {
						ok: true,
						auth: { kind: "agent", credentialId: "test-credential" },
						project: "default",
					} as AuthOutcome;
				},
			}),
		);
		await t.start();
		t.slots.gate.addOrphan(101, 0);
		t.slots.gate.addOrphan(102, 0);
		expect(t.slots.gate.busy).toBe(true);
		const request = vi.spyOn(t.slots, "request");

		const client = t.open("127.0.0.1", hello("a1", "go-1"));
		const status = await client.status;

		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(BUSY);
		expect(request).not.toHaveBeenCalled();
		expect({ waiting: t.slots.waiting, inUse: t.slots.inUse }).toEqual({ waiting: 0, inUse: 0 });
		expect(t.calls).toEqual([]);
		expect(connect).not.toHaveBeenCalled();
		expect({ waiting: pool.waitingCount, total: pool.totalCount }).toEqual({
			waiting: 0,
			total: 0,
		});
		expect(t.slots.gate.outstanding).toBe(0);
		await pool.end();
	});

	it("认证结束之后才归还名额和内存", async () => {
		let finish: (() => void) | undefined;
		const t = use(
			setup({
				slots: 1,
				reservedSmall: 0,
				authenticate: () =>
					new Promise<AuthOutcome>((resolve) => {
						finish = () =>
							resolve({
								ok: true,
								auth: { kind: "agent", credentialId: "test-credential" },
								project: "default",
							} as AuthOutcome);
					}),
			}),
		);
		await t.start();
		const client = t.open("127.0.0.1", hello("a1", "stuck-1"));
		const status = await client.status;
		expect(status?.code).toBe(String(Code.Unavailable));
		expect(status?.message).toBe(BUSY);
		await settle();
		expect(t.slots.inUse).toBe(1);
		expect(t.budget.used).toBeGreaterThan(0);
		expect(t.online).toHaveLength(0);

		finish?.();
		await eventually(() => expect(t.slots.inUse).toBe(0));
		expect(t.budget.used).toBe(0);
		expect(t.online).toHaveLength(0);
	});

	it("认证后接近上限的合法消息整条收下，留下的行完整，之后照常", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const client = t.open("127.0.0.1", hello("a1", "go-1"));
		await eventually(() => expect(t.online).toHaveLength(1));
		await eventually(() => expect(client.welcomed()).toBe(true));
		// 一批很大的日志。
		const lines = Array.from({ length: 1000 }, (_, i) => ({
			seq: BigInt(i + 1),
			text: `${"x".repeat(64 * 1024 - 8)}${String(i).padStart(8, "0")}`,
		}));
		const logs = frame(
			message({ body: { case: "logs", value: { taskId: "t", attempt: 1, lines } } }),
		);
		expect(logs.length).toBeGreaterThan(62 * 1024 * 1024);
		expect(logs.length).toBeLessThanOrEqual(AGENT_MESSAGE_MAX_BYTES);
		client.request.write(logs);
		// 整条消息都收下了，留下的行都是完整的。
		const kept = LOG_BATCH_TEXT_BYTES / (64 * 1024);
		await eventually(() => expect(t.messages).toEqual([kept]), 30_000);
		const body = t.received[0]?.body;
		expect(body?.case).toBe("logs");
		const got = body?.case === "logs" ? body.value : undefined;
		expect(got?.taskId).toBe("t");
		expect(got?.attempt).toBe(1);
		expect(got?.lines.map((line) => line.seq)).toEqual(
			lines.slice(0, kept).map((line) => line.seq),
		);
		expect(got?.lines.map((line) => line.text)).toEqual(
			lines.slice(0, kept).map((line) => line.text),
		);
		// 没收下的行有记录。
		expect(got === undefined ? 0 : droppedLines(got)).toBe(lines.length - kept);
		// 之后的消息照常收下，流没有断。
		client.request.write(
			frame(message({ body: { case: "heartbeat", value: { runningTasks: [] } } })),
		);
		await eventually(() => expect(t.messages).toEqual([kept, 0]));
		expect(t.rejected).toEqual([]);
	}, 60_000);
});
