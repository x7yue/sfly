// SessionPi（session-pi.ts）：一个会话的 pi 进程的归属，不经 SessionManager 直接断言（#1072 第 5.4 节）。
// 进程是真的（假 pi），助手服务自己的计时用手动推进的时钟；要让进程在被关掉之后还不退出，让假 pi 收下一句 `settle-ignore-term`
// （stdin 被关、SIGTERM 都不理，只有 SIGKILL 结束得了它）。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ASSISTANT_STOP_WAIT_MS } from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PiProcess } from "../src/pi-process.js";
import { eventually } from "./support/eventually.js";
import { PiFixture } from "./support/pi-fixture.js";

let f: PiFixture;
const start = () => {
	f = new PiFixture();
	return f;
};
afterEach(async () => {
	await f?.close();
});

/** 让这个进程变成「关了 stdin 也不退出、不理 SIGTERM」的。 */
const stubborn = async (process: PiProcess): Promise<void> => {
	const response = await process.request({ type: "prompt", message: "settle-ignore-term" });
	expect(response.success).toBe(true);
};
const killed = (process: PiProcess): void => {
	if (process.pid === undefined) throw new Error("进程没有进程号");
	globalThis.process.kill(process.pid, "SIGKILL");
};
/** 这个会话的 pi 原始事件（`events.jsonl`）的类型；只读以换行结尾的行（最后一行可能正写到一半）。 */
const rawTypes = (dir: string): string[] => {
	const path = join(dir, "events.jsonl");
	if (!existsSync(path)) return [];
	const lines = readFileSync(path, "utf8").split("\n");
	lines.pop();
	return lines.filter(Boolean).map((line) => (JSON.parse(line) as { type: string }).type);
};
/** 这个进程的临时目录（`tmpRoot` 下一个进程一个）。 */
const tmpDirs = (): string[] =>
	existsSync(f.tmpRoot) ? readdirSync(f.tmpRoot).map((name) => join(f.tmpRoot, name)) : [];
const settled = async (): Promise<void> => {
	await new Promise((resolve) => setImmediate(resolve));
};

describe("起、关、状态", () => {
	it("spawn 之后是现在的进程，按哪个工作台、工作区起的、没验过都记得；spawn(…, true) 不用再验", async () => {
		start();
		const pi = f.pi();
		expect([pi.process, pi.alive, pi.retiring, pi.unverified]).toEqual([
			undefined,
			false,
			0,
			false,
		]);
		expect(pi.startedFor(f.started)).toBe(false);
		const first = pi.spawn(f.started);
		expect(pi.process).toBe(first);
		expect([pi.alive, pi.retiring, pi.unverified]).toEqual([true, 0, true]);
		expect(pi.startedFor(f.started)).toBe(true);
		expect(pi.startedFor({ ...f.started, workbench: "别的" })).toBe(false);
		expect(pi.startedFor({ ...f.started, workdir: "/别的" })).toBe(false);
		pi.close();
		expect(await pi.waitRetired(() => false)).toBe("ready");
		pi.spawn(f.started, true);
		expect([pi.alive, pi.unverified]).toEqual([true, false]);
	});

	it("有正在退出的进程时 spawn 抛错（程序错误）；它退出之后可以起", async () => {
		start();
		const pi = f.pi();
		pi.spawn(f.started);
		pi.close();
		expect(pi.retiring).toBe(1);
		expect(() => pi.spawn(f.started)).toThrow("程序错误");
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect(pi.retiring).toBe(0);
		expect(() => pi.spawn(f.started)).not.toThrow();
	});

	it("close：现在的进程变成正在退出的，没有现在的进程时什么也不做", async () => {
		start();
		const pi = f.pi();
		pi.close();
		expect([pi.alive, pi.retiring]).toEqual([false, 0]);
		const first = pi.spawn(f.started);
		await stubborn(first);
		pi.close();
		expect([pi.process, pi.alive, pi.retiring]).toEqual([undefined, false, 1]);
		pi.close();
		expect(pi.retiring).toBe(1);
		// 关了 stdin 之后假 pi 不退出：进程还活着。
		expect(() => globalThis.process.kill(first.pid ?? 0, 0)).not.toThrow();
	});

	it("terminate 结束现在的进程，也结束正在退出的（关了 stdin、不理 SIGTERM 的）进程", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await pi.terminate();
		expect(first.exited).toBe(true);
		expect([pi.alive, pi.retiring]).toEqual([false, 0]);
		const second = pi.spawn(f.started);
		await stubborn(second);
		pi.close();
		expect(pi.retiring).toBe(1);
		await f.terminate(pi);
		expect(second.exited).toBe(true);
		expect(pi.retiring).toBe(0);
	});
});

describe("abandon：SIGKILL 之后还没退出的进程", () => {
	it("没有活着的进程返回 false；有的话挪到正在退出的、记成卡住的，进程自己没有被动", async () => {
		start();
		const pi = f.pi();
		expect(pi.abandon()).toBe(false);
		const first = pi.spawn(f.started);
		await stubborn(first);
		expect(pi.abandon()).toBe(true);
		expect([pi.process, pi.alive, pi.retiring]).toEqual([undefined, false, 1]);
		expect(pi.abandon()).toBe(false);
		expect(() => globalThis.process.kill(first.pid ?? 0, 0)).not.toThrow();
	});
});

describe("waitRetired", () => {
	it("没有正在退出的进程：马上就绪；这一轮已经被结束或停止了是 cancelled", async () => {
		start();
		const pi = f.pi();
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect(await pi.waitRetired(() => true)).toBe("cancelled");
	});

	it("关掉的进程：stopWaitMs 之前一直等，退出了就就绪；到了 stopWaitMs 还没退出是 failed，原因是「正在关闭」那句", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await stubborn(first);
		pi.close();
		let result: unknown;
		const waiting = pi.waitRetired(() => false).then((r) => (result = r));
		f.clock.advance(ASSISTANT_STOP_WAIT_MS - 1);
		await settled();
		expect(result).toBeUndefined();
		f.clock.advance(1);
		await waiting;
		expect(result).toEqual({
			outcome: "failed",
			reason: "上一个 pi 进程（正在关闭）没有退出，所以这一轮没有开始",
		});
		// 等不到的时候它仍在正在退出里：之后进程退出了就就绪。
		expect(pi.retiring).toBe(1);
		killed(first);
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect(pi.retiring).toBe(0);
	});

	it("卡住的进程：到了 stopWaitMs 还没退出是 failed，原因是「上一轮的 pi 进程没有退出」那句", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await stubborn(first);
		expect(pi.abandon()).toBe(true);
		let result: unknown;
		const waiting = pi.waitRetired(() => false).then((r) => (result = r));
		f.clock.advance(ASSISTANT_STOP_WAIT_MS);
		await waiting;
		expect(result).toEqual({
			outcome: "failed",
			reason: "上一轮的 pi 进程没有退出，所以这一轮没有开始",
		});
	});

	it("等的时候调用方这一轮被结束了：cancelled，不管有没有等到", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await stubborn(first);
		expect(pi.abandon()).toBe(true);
		let over = false;
		const waiting = pi.waitRetired(() => over);
		over = true;
		f.clock.advance(ASSISTANT_STOP_WAIT_MS);
		expect(await waiting).toBe("cancelled");
	});
});

describe("verify：恢复检查做完了", () => {
	it("只对现在的进程生效：已经不是现在的进程时什么也不做", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		pi.close();
		expect(await pi.waitRetired(() => false)).toBe("ready");
		const second = pi.spawn(f.started);
		expect(pi.unverified).toBe(true);
		pi.verify(first);
		expect(pi.unverified).toBe(true);
		pi.verify(undefined);
		expect(pi.unverified).toBe(true);
		pi.verify(second);
		expect(pi.unverified).toBe(false);
	});

	it("进程没了，没验过也跟着没了", async () => {
		start();
		const pi = f.pi();
		killed(pi.spawn(f.started));
		await eventually(() => expect(pi.alive).toBe(false));
		expect(pi.unverified).toBe(false);
	});
});

describe("退出和记录的通知：只有现在的进程的，通知时账已经记完", () => {
	it("现在的进程退出：通知一次，通知的那一刻 process 已经是 undefined、不在正在退出里（先记账再通知）", async () => {
		start();
		const seen: Array<Record<string, unknown>> = [];
		const pi = f.pi(f.owner(), {
			exit: (process, code, signal) => {
				seen.push({
					process,
					code,
					signal,
					current: pi.process,
					alive: pi.alive,
					retiring: pi.retiring,
					unverified: pi.unverified,
				});
			},
		});
		const first = pi.spawn(f.started);
		killed(first);
		await eventually(() => expect(seen).toHaveLength(1));
		expect(seen[0]).toEqual({
			process: first,
			code: null,
			signal: "SIGKILL",
			current: undefined,
			alive: false,
			retiring: 0,
			unverified: false,
		});
	});

	it("被关掉的、卡住的旧进程退出：不通知，正在退出的清掉了；之后现在的进程退出照常通知", async () => {
		start();
		const exits: PiProcess[] = [];
		const pi = f.pi(f.owner(), { exit: (process) => exits.push(process) });
		const first = pi.spawn(f.started);
		await stubborn(first);
		pi.close();
		killed(first);
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect([pi.retiring, exits.length]).toEqual([0, 0]);
		const second = pi.spawn(f.started);
		await stubborn(second);
		expect(pi.abandon()).toBe(true);
		killed(second);
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect([pi.retiring, exits.length]).toEqual([0, 0]);
		const third = pi.spawn(f.started);
		killed(third);
		await eventually(() => expect(exits).toEqual([third]));
	});

	it("记录：现在的进程的每一条都通知（通知时它就是现在的进程）；关掉之后它再发的记录只写 events.jsonl，不通知", async () => {
		start();
		const owner = f.owner();
		const seen: Array<{ type: unknown; current: boolean }> = [];
		const pi = f.pi(owner, {
			record: (process, record) =>
				seen.push({ type: record?.type, current: pi.process === process }),
		});
		const first = pi.spawn(f.started);
		await stubborn(first);
		await eventually(() => expect(seen.map((r) => r.type)).toContain("fake_prompt_text"));
		expect(seen.map((r) => r.type)[0]).toBe("fake_env");
		expect(seen.every((r) => r.current)).toBe(true);
		const before = seen.length;
		pi.close();
		// 关了 stdin：假 pi 写一条 `fake_stdin_closed`。它写进了 events.jsonl，没有通知。
		await eventually(() => expect(rawTypes(owner.dir)).toContain("fake_stdin_closed"));
		await settled();
		expect(seen).toHaveLength(before);
		expect(seen.map((r) => r.type)).not.toContain("fake_stdin_closed");
	});
});

describe("emptyTmp：一轮结束时清空这个会话最近那个进程的临时目录", () => {
	const leave = (dir: string) => writeFileSync(join(dir, "out.log"), "x");
	const only = (): string => {
		const [dir, ...rest] = tmpDirs();
		expect(rest).toEqual([]);
		if (!dir) throw new Error("没有临时目录");
		return dir;
	};

	it("现在的进程：清空它的目录，目录本身留着", async () => {
		start();
		const pi = f.pi();
		pi.spawn(f.started);
		const dir = only();
		leave(dir);
		pi.emptyTmp();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("关掉之后、进程还没退出：清空它的目录（目录要等它退出才整个删）", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await stubborn(first);
		const dir = only();
		pi.close();
		leave(dir);
		pi.emptyTmp();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("SIGKILL 之后还没退出的进程（abandon）：清空它的目录", async () => {
		start();
		const pi = f.pi();
		const first = pi.spawn(f.started);
		await stubborn(first);
		const dir = only();
		expect(pi.abandon()).toBe(true);
		leave(dir);
		pi.emptyTmp();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("进程退出之后目录已经整个删了：什么也不做、不抛错；没有进程的会话也一样", async () => {
		start();
		const pi = f.pi();
		expect(() => pi.emptyTmp()).not.toThrow();
		const first = pi.spawn(f.started);
		await stubborn(first);
		const dir = only();
		expect(pi.abandon()).toBe(true);
		killed(first);
		expect(await pi.waitRetired(() => false)).toBe("ready");
		expect(existsSync(dir)).toBe(false);
		expect(() => pi.emptyTmp()).not.toThrow();
	});
});
