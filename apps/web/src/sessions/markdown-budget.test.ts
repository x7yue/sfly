import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BudgetWorker, createBudget } from "./markdown-budget";
import type { BudgetReply, BudgetRequest } from "./markdown-budget.worker";

/** 假的 Worker：`reply` 决定怎么回应一条请求（不回应就是卡住了）。 */
class FakeWorker implements BudgetWorker {
	onmessage: ((event: { data: BudgetReply }) => void) | null = null;
	onerror: (() => void) | null = null;
	terminated = false;
	received: BudgetRequest[] = [];
	constructor(
		private readonly reply: (request: BudgetRequest, send: (r: BudgetReply) => void) => void,
		ready = true,
	) {
		if (ready) queueMicrotask(() => this.send({ type: "ready" }));
	}
	send(reply: BudgetReply) {
		if (!this.terminated) this.onmessage?.({ data: reply });
	}
	postMessage(request: BudgetRequest) {
		this.received.push(request);
		this.reply(request, (r) => this.send(r));
	}
	terminate() {
		this.terminated = true;
	}
}

const answers = (ok: boolean) => (r: BudgetRequest, send: (m: BudgetReply) => void) =>
	send({ type: "done", id: r.id, ok });
const hangs = () => undefined;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("解析预算", () => {
	it("在预算内解析完：true，同一段文字之后不再量", async () => {
		const workers: FakeWorker[] = [];
		const budget = createBudget(() => {
			const w = new FakeWorker(answers(true));
			workers.push(w);
			return w;
		});
		await expect(budget.check("正常的长文字")).resolves.toBe(true);
		expect(budget.cached("正常的长文字")).toBe(true);
		await expect(budget.check("正常的长文字")).resolves.toBe(true);
		expect(workers).toHaveLength(1);
		expect(workers[0]?.received).toHaveLength(1);
	});

	it("超过预算：false，Worker 被结束；下一段文字用新的 Worker，照常量", async () => {
		const workers: FakeWorker[] = [];
		const budget = createBudget(
			() => {
				const w = new FakeWorker(workers.length === 0 ? hangs : answers(true));
				workers.push(w);
				return w;
			},
			{ budgetMs: 200 },
		);
		const slow = budget.check("病态的写法");
		await vi.advanceTimersByTimeAsync(199);
		expect(workers[0]?.terminated).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		await expect(slow).resolves.toBe(false);
		expect(workers[0]?.terminated).toBe(true);
		expect(budget.cached("病态的写法")).toBe(false);
		await expect(budget.check("正常的")).resolves.toBe(true);
		expect(workers).toHaveLength(2);
	});

	it("Worker 说解析出错（爆栈）：false", async () => {
		const budget = createBudget(() => new FakeWorker(answers(false)));
		await expect(budget.check("x")).resolves.toBe(false);
	});

	it("预算从发出这段文字起算，不含 Worker 加载的时间", async () => {
		const budget = createBudget(
			() => {
				const w = new FakeWorker(answers(true), false);
				setTimeout(() => w.send({ type: "ready" }), 5000);
				return w;
			},
			{ budgetMs: 200 },
		);
		const verdict = budget.check("x");
		await vi.advanceTimersByTimeAsync(5001);
		await expect(verdict).resolves.toBe(true);
	});

	it("排队的只留最新的：被顶掉的得到 null", async () => {
		const budget = createBudget(() => new FakeWorker(hangs), { budgetMs: 200 });
		const first = budget.check("a");
		await vi.advanceTimersByTimeAsync(0);
		const second = budget.check("b");
		const third = budget.check("c");
		await expect(second).resolves.toBeNull();
		await vi.advanceTimersByTimeAsync(201);
		await expect(first).resolves.toBe(false);
		await vi.advanceTimersByTimeAsync(201);
		await expect(third).resolves.toBe(false);
	});

	it("Worker 起不来：不拦（null），也不缓存成「慢」", async () => {
		const budget = createBudget(
			() => {
				throw new Error("没有 Worker");
			},
			{ startupMs: 1000 },
		);
		await expect(budget.check("x")).resolves.toBeNull();
		expect(budget.cached("x")).toBeUndefined();
	});

	it("Worker 一直不报告加载完：超过启动时限按起不来处理", async () => {
		const w = new FakeWorker(answers(true), false);
		const budget = createBudget(() => w, { startupMs: 1000 });
		const verdict = budget.check("x");
		await vi.advanceTimersByTimeAsync(1001);
		await expect(verdict).resolves.toBeNull();
		expect(w.terminated).toBe(true);
	});
});
