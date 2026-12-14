// 手动时钟的虚拟定时器（#419）：`advance` 返回时，这段时间里到期的事已经做完（回调返回的 Promise 都等过）；
// 周期定时器在一个推进窗口里只跑最后一次——扫描都是看当前状态，跑中间那些次结果一样。
import { describe, expect, it } from "vitest";
import { ManualClock } from "./support/manual-clock.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("手动时钟的虚拟定时器", () => {
	it("advance 返回时，到期的回调已经做完（包括回调里等的异步写入）", async () => {
		const clock = new ManualClock(undefined, { timers: "virtual" });
		const done: string[] = [];
		clock.setTimeout(async () => {
			await wait(5);
			done.push("写入完成");
		}, 50);

		await clock.advance(100);
		expect(done).toEqual(["写入完成"]);
	});

	it("周期定时器在一个推进窗口里只跑最后一次，推进多久都只一次", async () => {
		const clock = new ManualClock(undefined, { timers: "virtual" });
		const at: Date[] = [];
		clock.setInterval(() => {
			at.push(clock.now());
		}, 20);

		await clock.advance(2 * 24 * 60 * 60 * 1000);
		const end = new Date("2026-01-01T00:00:00.000Z").getTime() + 2 * 24 * 60 * 60 * 1000;
		expect(at.map((d) => d.getTime())).toEqual([end]);
	});

	it("一次性定时器按原顺序夹在周期定时器中间", async () => {
		const clock = new ManualClock(undefined, { timers: "virtual" });
		const events: string[] = [];
		clock.setInterval(() => events.push(`周期@${clock.now().getTime() % 1000}`), 20);
		clock.setTimeout(() => events.push(`一次@${clock.now().getTime() % 1000}`), 30);

		await clock.advance(40);
		expect(events).toEqual(["周期@20", "一次@30", "周期@40"]);
	});

	it("窗口之外的事不做，取消的定时器不跑", async () => {
		const clock = new ManualClock(undefined, { timers: "virtual" });
		const fired: string[] = [];
		clock.setTimeout(() => fired.push("窗口外"), 1_000);
		const cancelled = clock.setInterval(() => fired.push("已取消"), 10);
		cancelled.clear();

		await clock.advance(999);
		expect(fired).toEqual([]);
	});
});
