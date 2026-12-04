// pi 进程的先后：两条以前没有测试守着的顺序（#1072 第 5 节，变异检查里存活的 M3c、M8）。
// - 恢复不了换新会话时，空会话的旧 pi 退出之后才起新的：任何时候这个会话只有一个活着的 pi（两个 pi 不能同时写同一个会话文件）。
//   reclaim.test.ts 里「旧的（空会话的）pi 先退出、再起新的」守的是同一句话，但那里的假 pi 一关 stdin 就马上退出，新进程启动比
//   旧进程退出慢，看不出区别；这里让旧 pi 关 stdin 之后 2 秒才退出。
// - 结束会话时有一轮在做：这一轮的 `turn_end` 发出之后才关 pi 的 stdin（协议「结束会话」），不是 `end` 一到就关。
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IDLE_RECLAIM_MS } from "../src/sessions.js";
import { eventually } from "./support/eventually.js";
import { Harness, type HarnessOptions } from "./support/harness.js";
import { ManualClock } from "./support/manual-clock.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];

let current: Harness | undefined;
afterEach(async () => {
	await current?.close();
	current = undefined;
});

const start = async (options: HarnessOptions = {}) => {
	current = await Harness.start({ piArgv: FAKE_PI, ...options });
	return current;
};

type Raw = Record<string, unknown> & { type: string; t?: number; pid?: number };
/** 这个会话的 pi 原始事件（`events.jsonl`，所有 pi 进程的都写在里面）；只读以换行结尾的行（最后一行可能正写到一半）。 */
const raw = (h: Harness, id: string): Raw[] => {
	const path = join(h.dataDir, "sessions", id, "events.jsonl");
	if (!existsSync(path)) return [];
	const lines = readFileSync(path, "utf8").split("\n");
	lines.pop();
	return lines.filter(Boolean).map((line) => JSON.parse(line) as Raw);
};
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("恢复不了换新会话：旧的空会话 pi 退出之后才起新的", () => {
	it("旧 pi 关了 stdin、2 秒后才退出：新 pi 在它退出之后才起，任何时候最多一个活着", async () => {
		const clock = new ManualClock();
		const h = await start({ clock });
		const id = crypto.randomUUID();
		expect((await h.prompt(id, { turn: 1, text: "settle 第一句" })).status).toBe(202);
		expect(await h.turnEnd(id, 1)).toMatchObject({ outcome: "completed" });
		// 第 1 轮的 pi 闲置回收，pi 的会话文件替身弄丢：下一轮起来的 pi 是空会话；会话文件目录里放 `fake-slow-close`，
		// 它（恢复检查里被关掉的那个）关 stdin 之后过 2 秒才退出。新会话的目录是挪走旧目录之后新建的，里面没有这个文件。
		clock.advance(IDLE_RECLAIM_MS);
		await eventually(() => expect(h.sessions.activeProcesses).toBe(0));
		const dir = join(h.dataDir, "sessions", id, "pi-session");
		rmSync(join(dir, "fake-session.json"));
		writeFileSync(join(dir, "fake-slow-close"), "");
		let peak = 0;
		const watcher = setInterval(() => {
			const pids = new Set(
				raw(h, id).flatMap((r) => (r.type === "fake_env" && r.pid ? [r.pid] : [])),
			);
			peak = Math.max(peak, [...pids].filter(alive).length);
		}, 3);
		try {
			expect((await h.prompt(id, { turn: 2, text: "settle 接着做" })).status).toBe(202);
			expect(await h.turnEnd(id, 2, 30_000)).toMatchObject({ outcome: "completed" });
		} finally {
			clearInterval(watcher);
		}
		const records = raw(h, id);
		const starts = records.filter((r) => r.type === "fake_env");
		// 第 1 轮的、恢复检查里发现是空会话的、换了新会话之后的，三个 pi。
		expect(starts).toHaveLength(3);
		expect(peak, "任何时候最多一个活着的 pi（这一轮做完时旧的还在退出就是 2）").toBeLessThanOrEqual(
			1,
		);
		const exiting = records.find((r) => r.type === "fake_exiting");
		expect(exiting?.t, "新 pi 起来、这一轮做完时，旧 pi 还没有退出").toBeDefined();
		expect(starts[2]?.t, "新 pi 的启动不晚于旧 pi 的退出").toBeGreaterThanOrEqual(
			exiting?.t as number,
		);
	}, 60_000);
});

describe("结束会话：这一轮的 turn_end 发出之后才关 pi 的 stdin", () => {
	it("有一轮在做时收到 end：turn_end 发出的那一刻 pi 还活着（stdin 还没关），之后才关", async () => {
		// 默认的 10 秒等 agent_settled 缩短，有问题时这一轮也很快结束，不拖慢测试。
		const h = await start({ abortSettleMs: 400, killGraceMs: 400 });
		const id = crypto.randomUUID();
		expect((await h.prompt(id, { text: "hang" })).status).toBe(202);
		await eventually(() =>
			expect(raw(h, id).filter((r) => r.type === "turn_start").length).toBeGreaterThanOrEqual(1),
		);
		const pid = h.sessions.pid(id) as number;
		expect(pid).toBeDefined();
		// 事件总线是同步调用订阅者的：在 turn_end 发出的那一步里看进程还在不在。
		let aliveAtTurnEnd: boolean | undefined;
		const unsubscribe = h.bus.subscribe((line) => {
			const record = JSON.parse(line) as { event?: { type?: string } };
			if (record.event?.type === "turn_end") aliveAtTurnEnd = alive(pid);
		});
		try {
			expect((await h.end(id)).status).toBe(202);
			expect(await h.turnEnd(id)).toMatchObject({ outcome: "stopped", reason: "会话结束了" });
		} finally {
			unsubscribe();
		}
		expect(aliveAtTurnEnd, "turn_end 发出的那一刻 pi 已经被关了").toBe(true);
		// turn_end 之后才关：进程退出，位置释放。
		await eventually(() => expect(alive(pid)).toBe(false));
		await eventually(() => expect(h.sessions.activeProcesses).toBe(0));
		expect(raw(h, id).map((r) => r.type)).toContain("fake_stdin_closed");
	});
});
