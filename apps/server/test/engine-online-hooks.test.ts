// Agent 上线处理的观测回调：没有回调时行为不变；回调出错不改变上线处理的结果。
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentConnection } from "../src/agents/agent-hub.js";
import { DispatchProtocol } from "../src/engine/dispatch-protocol.js";
import { DEFAULT_PROJECT } from "../src/projects/project-id.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const CONN = { ref: { project: DEFAULT_PROJECT, name: "agent-x" } } as unknown as AgentConnection;

describe("Agent 上线处理的观测回调", () => {
	let cp: TestControlPlane;
	let before: (() => void | Promise<void>) | undefined;
	let after: (() => void) | undefined;
	let logged: string[] = [];
	let logFails = false;

	beforeAll(async () => {
		cp = await startTestControlPlane({
			dispatchHooks: {
				beforeOnline: () => before?.(),
				afterOnline: () => after?.(),
				log: (message) => {
					logged.push(message);
					if (logFails) throw new Error("log");
				},
			},
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		before = undefined;
		after = undefined;
		logged = [];
		logFails = false;
	});
	afterAll(async () => {
		await cp.close();
	});

	it("原处理失败、结束回调也出错：抛出的是原处理的错误", async () => {
		const original = new Error("original");
		vi.spyOn(DispatchProtocol.prototype, "onOnline").mockRejectedValue(original);
		after = () => {
			throw new Error("after");
		};
		await expect(cp.current.engine.onOnline(CONN, [])).rejects.toBe(original);
		expect(logged).toHaveLength(1);
	});

	it("原处理成功、结束回调出错：上线处理成功，出错记进日志", async () => {
		vi.spyOn(DispatchProtocol.prototype, "onOnline").mockResolvedValue(undefined);
		after = () => {
			throw new Error("after");
		};
		await expect(cp.current.engine.onOnline(CONN, [])).resolves.toBeUndefined();
		expect(logged).toHaveLength(1);
		// 日志里没有回调的错误文字。
		expect(logged).toEqual(["sfly: 上线之后的回调出错"]);
	});

	it("记日志也出错：原处理成功仍成功", async () => {
		vi.spyOn(DispatchProtocol.prototype, "onOnline").mockResolvedValue(undefined);
		logFails = true;
		after = () => {
			throw new Error("after");
		};
		await expect(cp.current.engine.onOnline(CONN, [])).resolves.toBeUndefined();
		expect(logged).toHaveLength(1);
	});

	it("记日志也出错：原处理失败仍抛原来的错误", async () => {
		const original = new Error("original");
		vi.spyOn(DispatchProtocol.prototype, "onOnline").mockRejectedValue(original);
		logFails = true;
		after = () => {
			throw new Error("after");
		};
		await expect(cp.current.engine.onOnline(CONN, [])).rejects.toBe(original);
		expect(logged).toHaveLength(1);
	});

	it("开始回调出错：上线处理没有做，结束回调照常调用，抛出的是开始回调的错误", async () => {
		const handled = vi.spyOn(DispatchProtocol.prototype, "onOnline").mockResolvedValue(undefined);
		const started = new Error("before");
		before = () => {
			throw started;
		};
		const ended = vi.fn();
		after = ended;
		await expect(cp.current.engine.onOnline(CONN, [])).rejects.toBe(started);
		expect(handled).not.toHaveBeenCalled();
		expect(ended).toHaveBeenCalledTimes(1);
	});

	it("两个回调都配置时，上线处理照常调用、结束回调在它之后调用", async () => {
		const order: string[] = [];
		vi.spyOn(DispatchProtocol.prototype, "onOnline").mockImplementation(async () => {
			order.push("handled");
		});
		before = () => {
			order.push("before");
		};
		after = () => {
			order.push("after");
		};
		await cp.current.engine.onOnline(CONN, []);
		expect(order).toEqual(["before", "handled", "after"]);
	});
});

describe("没有配置回调时的上线处理", () => {
	let cp: TestControlPlane;

	beforeAll(async () => {
		cp = await startTestControlPlane();
	});
	afterAll(async () => {
		vi.restoreAllMocks();
		await cp.close();
	});

	it("上线处理立即开始", async () => {
		const handled = vi.spyOn(DispatchProtocol.prototype, "onOnline").mockResolvedValue(undefined);
		const done = cp.current.engine.onOnline(CONN, []);
		expect(handled).toHaveBeenCalledTimes(1);
		await done;
	});
});
