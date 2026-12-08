// 握手完成之后，在线的连接不再持有握手收到的内容。
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventually } from "./support/eventually.js";
import { frame, message, setup } from "./support/handshake-harness.js";

const seen = vi.hoisted(() => ({ refs: [] as WeakRef<object>[] }));

vi.mock("../src/gateway/storable.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/gateway/storable.js")>();
	return {
		...original,
		storable: (...args: Parameters<typeof original.storable>) => {
			const out = original.storable(...args);
			if (out.body.case === "hello" && args[0].body.case === "hello" && seen.refs.length === 0) {
				seen.refs.push(
					new WeakRef(args[0].body.value.installedPackages),
					new WeakRef(out.body.value.installedPackages),
				);
			}
			return out;
		},
	};
});

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const collect = async () => {
	for (let i = 0; i < 20; i++) {
		gc();
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
};

describe("握手之后在线的连接", () => {
	let current: ReturnType<typeof setup> | undefined;
	afterEach(async () => {
		await current?.close();
		current = undefined;
		seen.refs.length = 0;
	});

	it("不再持有握手收到的清单", async () => {
		const t = setup({ slots: 1, reservedSmall: 0 });
		current = t;
		await t.start();
		const installedPackages = Array.from({ length: 2000 }, (_, i) => ({
			name: `package-${i}`,
			version: "1.0.0",
		}));
		const first = frame(
			message({
				body: {
					case: "hello",
					value: {
						name: "agent-a",
						token: "go-1",
						slots: 1,
						monotonicMs: 1n,
						agentVersion: "9.9.9",
						installedPackages,
					},
				},
			}),
		);
		const client = t.open("127.0.0.1", first);
		await eventually(() => expect(t.online).toHaveLength(1));
		expect(seen.refs).toHaveLength(2);
		await collect();
		expect(seen.refs.map((ref) => ref.deref() !== undefined)).toEqual([false, false]);
		client.request.close();
	});
});
