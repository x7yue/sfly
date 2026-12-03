// 带密码的弹窗的提交（#1090 第 2 轮）：用可控的 Promise 验证取值与清空的顺序、失败时留下的内容、关闭重开之后旧请求的影响。
import { ApiError } from "@sfly/client";
import { describe, expect, test } from "vitest";
import { RequestGate, submitSecret } from "./submit";

/** 一个可手动放行的请求。 */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** 假的两个输入框。 */
const inputs = (password: string, again: string) => {
	const state = { password, again };
	return {
		state,
		take: () => {
			const body = { password: state.password, again: state.again };
			state.password = "";
			state.again = "";
			return body;
		},
	};
};

const MARKER = "marker-not-a-secret-3f9a";
const harness = () => {
	const gate = new RequestGate();
	const log: string[] = [];
	const ui = { pending: false, message: undefined as string | undefined, done: 0 };
	const run = (
		box: ReturnType<typeof inputs>,
		send: Parameters<typeof submitSecret<{ password: string; again: string }, string>>[0]["send"],
	) =>
		submitSecret({
			gate,
			take: box.take,
			send,
			describe: (e) => (e instanceof ApiError ? `失败：${e.message}` : "失败"),
			onStart: () => {
				ui.pending = true;
			},
			onDone: () => {
				ui.pending = false;
				ui.done += 1;
				log.push("done");
			},
			onFailed: (message) => {
				ui.pending = false;
				ui.message = message;
				log.push("failed");
			},
			onStaleDone: () => log.push("stale-done"),
		});
	return { gate, log, ui, run };
};

describe("取值和清空在发请求之前", () => {
	test("请求入口处两个输入框已经是空的，请求拿到的是提交的值", async () => {
		const box = inputs("first-value", "second-value");
		const { run } = harness();
		let seen: { inputs: typeof box.state; body: { password: string; again: string } } | undefined;
		const request = deferred<string>();
		const pending = run(box, (body) => {
			seen = { inputs: { ...box.state }, body };
			return request.promise;
		});
		expect(seen?.inputs).toEqual({ password: "", again: "" });
		expect(seen?.body).toEqual({ password: "first-value", again: "second-value" });
		request.resolve("ok");
		await pending;
	});
});

describe("失败只留下可展示的文字", () => {
	test("带 details 和 cause 的错误：回调里只有一句话，找不到标记", async () => {
		const box = inputs("p", "p");
		const { run, log, ui } = harness();
		const error = new ApiError({
			status: 400,
			code: "invalid_request",
			message: "不合格",
			details: [{ input: MARKER }],
			cause: new Error(MARKER),
			method: "POST",
			path: "/users",
		});
		await run(box, () => Promise.reject(error));
		expect(typeof ui.message).toBe("string");
		expect(JSON.stringify([ui, log])).not.toContain(MARKER);
		expect(ui.message).toBe("失败：不合格");
	});
});

describe("关闭、重新打开之后，旧请求只影响自己的那次打开", () => {
	test("旧请求成功：不调 onDone（不关新表单），调 onStaleDone（刷新列表）", async () => {
		const first = deferred<string>();
		const { gate, run, log, ui } = harness();
		const old = run(inputs("a", "a"), () => first.promise);
		gate.reset(); // 取消，重新打开
		const second = deferred<string>();
		const fresh = run(inputs("b", "b"), () => second.promise);
		first.resolve("ok");
		await old;
		expect(log).toEqual(["stale-done"]);
		expect(ui.done).toBe(0);
		second.resolve("ok");
		await fresh;
		expect(log).toEqual(["stale-done", "done"]);
	});

	test("旧请求失败：不把错误写进新的表单", async () => {
		const first = deferred<string>();
		const { gate, run, log, ui } = harness();
		const old = run(inputs("a", "a"), () => first.promise);
		gate.reset();
		first.reject(
			new ApiError({ status: 409, code: "x", message: "旧的错", method: "POST", path: "/users" }),
		);
		await old;
		expect(ui.message).toBeUndefined();
		expect(log).toEqual([]);
	});

	test("没有关过：成功和失败照常落到界面上", async () => {
		const { run, log, ui } = harness();
		await run(inputs("a", "a"), () => Promise.resolve("ok"));
		await run(inputs("a", "a"), () => Promise.reject(new Error("x")));
		expect(log).toEqual(["done", "failed"]);
		expect(ui.message).toBe("失败");
	});
});
