// 握手完成之后，在线的连接不再持有握手收到的内容。
import v8 from "node:v8";
import vm from "node:vm";
import type { Hello } from "@sfly/proto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventually } from "./support/eventually.js";
import { frame, message, setup } from "./support/handshake-harness.js";

const seen = vi.hoisted(() => ({ refs: new Map<string, WeakRef<object>>() }));

vi.mock("../src/gateway/storable.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/gateway/storable.js")>();
	return {
		...original,
		storable: (...args: Parameters<typeof original.storable>) => {
			const out = original.storable(...args);
			const [raw] = args;
			if (out.body.case === "hello" && raw.body.case === "hello" && seen.refs.size === 0) {
				const before = raw.body.value;
				const after = out.body.value;
				const track = (label: string, value: object | undefined) => {
					if (value !== undefined) seen.refs.set(label, new WeakRef(value));
				};
				track("原始 Hello", before);
				track("整形后的 Hello", after);
				track("原始 peer", before.peer);
				track("整形后的 peer", after.peer);
				track("原始 installedPackages", before.installedPackages);
				track("整形后的 installedPackages", after.installedPackages);
				track("原始 devPackages", before.devPackages);
				track("整形后的 devPackages", after.devPackages);
				track("原始 capabilities", before.capabilities);
				track("整形后的 capabilities", after.capabilities);
				track("原始 runningTasks", before.runningTasks);
				track("整形后的 runningTasks", after.runningTasks);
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
		seen.refs.clear();
	});

	it("不再持有握手收到的内容", async () => {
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
						os: "li\u0000nux",
						installedPackages,
						devPackages: [{ name: "dev-a", source: "/src" }],
						capabilities: [{ name: "cap-a", version: 1 }],
						runningTasks: [{ taskId: "11111111-1111-1111-1111-111111111111", attempt: 1 }],
						peer: { port: 7000, publicAddress: "203.0.113.5", listenError: "bad\u0000port" },
					},
				},
			}),
		);
		const client = t.open("127.0.0.1", first);
		await eventually(() => expect(t.online).toHaveLength(1));
		expect(seen.refs.get("原始 Hello")).toBeDefined();
		expect(seen.refs.get("原始 peer")).toBeDefined();
		expect(seen.refs.get("整形后的 peer")).toBeDefined();
		await collect();
		const alive = [...seen.refs].filter(([, ref]) => ref.deref() !== undefined);
		// 读取一侧可能还拿着刚收到的那条消息本身：它在也行，但里面不再有握手收到的内容。
		const shells = alive.filter(([label]) => label.endsWith("Hello"));
		const others = alive.filter(([label]) => !label.endsWith("Hello")).map(([label]) => label);
		expect(others).toEqual([]);
		for (const [, ref] of shells) {
			const left = ref.deref() as Hello;
			expect(left.token).toBe("");
			expect(left.os).toBe("");
			expect(left.arch).toBe("");
			expect(left.agentVersion).toBe("");
			expect(left.peer).toBeUndefined();
			expect(left.installedPackages).toEqual([]);
			expect(left.devPackages).toEqual([]);
			expect(left.capabilities).toEqual([]);
			expect(left.runningTasks).toEqual([]);
		}
		client.request.close();
	});
});
