import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BudgetWorker, budgetView, createBudget } from "./markdown-budget";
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
		await expect(budget.check("正常的长文字").verdict).resolves.toBe("ok");
		expect(budget.cached("正常的长文字")).toBe("ok");
		await expect(budget.check("正常的长文字").verdict).resolves.toBe("ok");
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
		const slow = budget.check("病态的写法").verdict;
		await vi.advanceTimersByTimeAsync(199);
		expect(workers[0]?.terminated).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		await expect(slow).resolves.toBe("timeout");
		expect(workers[0]?.terminated).toBe(true);
		expect(budget.cached("病态的写法")).toBe("timeout");
		await expect(budget.check("正常的").verdict).resolves.toBe("ok");
		expect(workers).toHaveLength(2);
	});

	it("Worker 说解析出错（爆栈）：false", async () => {
		const budget = createBudget(() => new FakeWorker(answers(false)));
		await expect(budget.check("x").verdict).resolves.toBe("error");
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
		const verdict = budget.check("x").verdict;
		await vi.advanceTimersByTimeAsync(5001);
		await expect(verdict).resolves.toBe("ok");
	});

	it("好几段文字按先后排队，每一段都量（没有「被顶掉」的）：先量的超时不影响后面的", async () => {
		const workers: FakeWorker[] = [];
		const budget = createBudget(
			() => {
				const w = new FakeWorker((r, send) => {
					// 第一个 Worker 卡住，换上的新 Worker 回答。
					if (workers.length > 1) send({ type: "done", id: r.id, ok: true });
				});
				workers.push(w);
				return w;
			},
			{ budgetMs: 200 },
		);
		const first = budget.check("a").verdict;
		await vi.advanceTimersByTimeAsync(0);
		const second = budget.check("b").verdict;
		const third = budget.check("c").verdict;
		await vi.advanceTimersByTimeAsync(201);
		await expect(first).resolves.toBe("timeout");
		await expect(second).resolves.toBe("ok");
		await expect(third).resolves.toBe("ok");
	});

	it("同一段文字同时有几个人要：合在一起量一次", async () => {
		const w = new FakeWorker(answers(true));
		const budget = createBudget(() => w);
		const one = budget.check("同一段");
		const two = budget.check("同一段");
		await expect(one.verdict).resolves.toBe("ok");
		await expect(two.verdict).resolves.toBe("ok");
		expect(w.received).toHaveLength(1);
	});

	it("cancel：还没开始量的撤掉，不再占 Worker；已经在量的照量完、结论缓存", async () => {
		const w = new FakeWorker((r, send) => {
			if (r.text === "running") setTimeout(() => send({ type: "done", id: r.id, ok: true }), 50);
			else send({ type: "done", id: r.id, ok: true });
		});
		const budget = createBudget(() => w);
		const running = budget.check("running");
		await vi.advanceTimersByTimeAsync(0);
		const queued = budget.check("queued");
		queued.cancel();
		running.cancel();
		await vi.advanceTimersByTimeAsync(100);
		expect(w.received.map((r) => r.text)).toEqual(["running"]);
		expect(budget.cached("running")).toBe("ok");
		expect(budget.cached("queued")).toBeUndefined();
	});

	it("Worker 起不来：不拦（null），也不缓存成「慢」", async () => {
		const budget = createBudget(
			() => {
				throw new Error("没有 Worker");
			},
			{ startupMs: 1000 },
		);
		await expect(budget.check("x").verdict).resolves.toBeNull();
		expect(budget.cached("x")).toBeUndefined();
	});

	it("Worker 一直不报告加载完：超过启动时限按起不来处理", async () => {
		const w = new FakeWorker(answers(true), false);
		const budget = createBudget(() => w, { startupMs: 1000 });
		const verdict = budget.check("x").verdict;
		await vi.advanceTimersByTimeAsync(1001);
		await expect(verdict).resolves.toBeNull();
		expect(w.terminated).toBe(true);
	});
});

describe("一条话此刻的结论（budgetView）：换了文字之后，没量过的新文字不能沿用上一段的结论", () => {
	it("A 量过、超了预算；换成没量过的 B，Worker 还没答复：B 在等待（null），不是最终回退；B 通过之后用 B 的结论", async () => {
		// 第一个 Worker 卡住（A 超时）；之后起的 Worker 对 B 先不答复，由测试放行。
		const workers: FakeWorker[] = [];
		let releaseB: (() => void) | undefined;
		const budget = createBudget(
			() => {
				const w = new FakeWorker(
					workers.length === 0
						? hangs
						: (r, send) => {
								releaseB = () => send({ type: "done", id: r.id, ok: true });
							},
				);
				workers.push(w);
				return w;
			},
			{ budgetMs: 200 },
		);
		const a = budget.check("长文 A");
		await vi.advanceTimersByTimeAsync(201);
		await expect(a.verdict).resolves.toBe("timeout");
		const settledA = { text: "长文 A", verdict: "timeout" as const };
		// 当前文字是 A：结论就是 A 的。
		expect(budgetView("长文 A", budget.cached("长文 A"), settledA)).toEqual(settledA);

		// 换成 B：B 没有结论，沿用 A 的 timeout 就会把没量过的 B 当成最终回退。
		const b = budget.check("长文 B");
		await vi.advanceTimersByTimeAsync(0);
		expect(budget.cached("长文 B")).toBeUndefined();
		expect(budgetView("长文 B", budget.cached("长文 B"), settledA)).toBeNull();
		releaseB?.();
		await expect(b.verdict).resolves.toBe("ok");
		expect(budgetView("长文 B", budget.cached("长文 B"), settledA)).toEqual({
			text: "长文 B",
			verdict: "ok",
		});
	});

	it("上一段通过了：换成还没量过的新文字时先照上一段（逐字出现时不闪）；上一段是 error 同样不沿用", () => {
		const ok = { text: "旧", verdict: "ok" as const };
		expect(budgetView("新", undefined, ok)).toEqual(ok);
		expect(budgetView("新", undefined, { text: "旧", verdict: "error" })).toBeNull();
		expect(budgetView("新", undefined, null)).toBeNull();
		expect(budgetView("新", "timeout", ok)).toEqual({ text: "新", verdict: "timeout" });
	});
});
