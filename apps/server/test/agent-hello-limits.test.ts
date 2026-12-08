import { Code } from "@connectrpc/connect";
import { afterEach, describe, expect, it } from "vitest";
import { runningTasksLimit } from "../src/gateway/field-quota.js";
import { eventually } from "./support/eventually.js";
import { frame, hello, message, settle, setup } from "./support/handshake-harness.js";

describe("握手里的名称和令牌过长", () => {
	let current: ReturnType<typeof setup> | undefined;
	afterEach(async () => {
		await current?.close();
		current = undefined;
	});

	it("名称过长的握手被拒绝，不进入认证", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		const client = t.open("127.0.0.1", hello("n".repeat(10_000), "go-1"));
		const status = await client.status;
		expect(status?.code).toBe(String(Code.InvalidArgument));
		await settle();
		expect(t.calls).toEqual([]);
	});

	it("令牌过长的握手被拒绝，不进入认证", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		const client = t.open("127.0.0.1", hello("a1", `go-${"t".repeat(5000)}`));
		const status = await client.status;
		expect(status?.code).toBe(String(Code.Unauthenticated));
		await settle();
		expect(t.calls).toEqual([]);
	});

	it("名称和令牌合格的握手照常完成", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		t.open("127.0.0.1", hello("a".repeat(64), `go-${"t".repeat(100)}`));
		await settle();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(t.online).toHaveLength(1);
	});
});

describe("心跳里的运行中任务过多", () => {
	it("只收下允许的个数", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		try {
			await t.start();
			const client = t.open("127.0.0.1", hello("a1", "go-1"));
			await eventually(() => expect(t.online).toHaveLength(1));
			const many = Array.from({ length: runningTasksLimit(1) + 500 }, (_, i) => ({
				taskId: `t${i}`,
				attempt: 1,
			}));
			client.request.write(
				frame(message({ body: { case: "heartbeat", value: { runningTasks: many } } })),
			);
			await eventually(() => expect(t.messages).toEqual([runningTasksLimit(1)]));
		} finally {
			await t.close();
		}
	});
});
