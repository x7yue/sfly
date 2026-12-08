// Agent 结束发送之后，控制面这边的连接立刻结束。
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventually } from "./support/eventually.js";
import { hello, setup } from "./support/handshake-harness.js";

describe("Agent 结束发送", () => {
	let current: ReturnType<typeof setup> | undefined;
	afterEach(async () => {
		await current?.close();
		current = undefined;
	});

	it("还在等响应时，连接立刻结束，不等离线记录", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		let finish: () => void = () => {};
		vi.mocked(t.hub.detach).mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		const client = t.open("127.0.0.1", hello("agent-a", "go-1"));
		await eventually(() => expect(t.online).toHaveLength(1));
		expect(t.connection.closed).toBe(false);

		client.request.end();
		await eventually(() => expect(t.connection.closed).toBe(true));
		expect(t.hub.detach).toHaveBeenCalledTimes(1);

		finish();
		client.request.close();
		await client.status;
	});
});
