// 助手的话的解析预算（#769）：模型写得出来的病态 Markdown 有几种解析时间随长度平方增长（嵌套交替的强调、脚注里连写的 `>`……），
// 一种写法补一道总有漏的。通用的办法是不管是哪一种：**长的文字先交给 Web Worker 试解析一遍，超过 {@link BUDGET_MS} 毫秒就把 Worker 结束掉，
// 这一条按纯文字显示**；主线程只在 Worker 说「在预算内解析完了」之后才自己解析，所以不会被卡住超过预算的量。
// 短文字（不到 {@link GATE_MIN_CHARS} 个字符）不走这一步：平方级的写法要长到几 KB 才慢（2000 层、14 KB 是 0.76 秒），几 KB 以内的最坏也在预算以内，
// 省得每条短消息都闪一下纯文字。
// Worker 起不来（浏览器不支持、被拦）时不拦：退回原来的几道静态检查（`AssistantMarkdown.tsx`）。

import type { BudgetReply, BudgetRequest } from "./markdown-budget.worker";

/** 解析的时间预算（毫秒）：正常的 100 KB Markdown 热了之后约 116 毫秒（#769 量的）；Worker 刚起来、CPU 紧时慢几倍，所以留 1500（CI 的慢机器上 60 KB 的正常文字冷启动要几百毫秒；病态的写法要几秒到几十秒）：卡的只是 Worker，页面不受影响，预算只决定一条话多久之内显示成排好版的样子。 */
const BUDGET_MS = 1500;
/** 不到这么多个字符的文字不过预算这一关。 */
export const GATE_MIN_CHARS = 4000;
/** Worker 加载完（模块下载、初始化）最多等多久；不算在预算里。超过按「起不来」处理。 */
const STARTUP_MS = 10_000;
const CACHE_LIMIT = 200;

/** Worker 的最小接口（测试里换成假的）。 */
export interface BudgetWorker {
	postMessage(message: BudgetRequest): void;
	terminate(): void;
	onmessage: ((event: { data: BudgetReply }) => void) | null;
	onerror: (() => void) | null;
}

/** 一段文字的结论：`ok` 在预算内解析完了；`timeout` 超过预算（Worker 被结束）；`error` Worker 里解析或转换抛了错（爆栈、树太深……）。后两种按纯文字显示。 */
export type BudgetVerdict = "ok" | "timeout" | "error";

export interface Budget {
	/** 已经量过的结论；没量过是 undefined。 */
	cached(text: string): BudgetVerdict | undefined;
	/**
	 * 量一下这段文字：`verdict` 兑现 {@link BudgetVerdict}，null 是 Worker 起不来（不拦）。
	 * 同一时刻只有一个在量，别的按先后排队（同一段文字合在一起量一次）；`cancel` 把还没开始量的撤掉（页面上这一条的文字又变了、
	 * 或者不显示了），已经在量的照量完（结论照样缓存）。**不会有「被顶掉」的情况**：一个会话页上有好几条长的话时每一条都要量。
	 */
	check(text: string): { verdict: Promise<BudgetVerdict | null>; cancel(): void };
}

type Job = { text: string; resolvers: Set<(verdict: BudgetVerdict | null) => void> };

export function createBudget(
	spawn: () => BudgetWorker,
	options: { budgetMs?: number; startupMs?: number } = {},
): Budget {
	const budgetMs = options.budgetMs ?? BUDGET_MS;
	const startupMs = options.startupMs ?? STARTUP_MS;
	const cache = new Map<string, BudgetVerdict>();
	let worker: BudgetWorker | null = null;
	let ready: Promise<boolean> | null = null;
	let running: Job | null = null;
	const waiting: Job[] = [];
	let nextId = 0;

	const remember = (text: string, verdict: BudgetVerdict) => {
		cache.delete(text);
		cache.set(text, verdict);
		if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
	};

	/** 起一个 Worker，等它报告加载完；起不来是 false。 */
	function start(): Promise<boolean> {
		if (ready !== null) return ready;
		ready = new Promise<boolean>((resolve) => {
			let w: BudgetWorker;
			try {
				w = spawn();
			} catch {
				resolve(false);
				return;
			}
			worker = w;
			const timer = setTimeout(() => {
				w.terminate();
				if (worker === w) worker = null;
				resolve(false);
			}, startupMs);
			w.onerror = () => {
				clearTimeout(timer);
				w.terminate();
				if (worker === w) worker = null;
				resolve(false);
			};
			w.onmessage = (event) => {
				if (event.data.type !== "ready") return;
				clearTimeout(timer);
				resolve(true);
			};
		});
		return ready;
	}

	function measure(w: BudgetWorker, text: string): Promise<BudgetVerdict> {
		nextId += 1;
		const id = nextId;
		return new Promise<BudgetVerdict>((resolve) => {
			const timer = setTimeout(() => {
				// 超时：结束这个 Worker（卡在平方级解析里的线程只能这样停），下一次再起一个。
				w.terminate();
				if (worker === w) {
					worker = null;
					ready = null;
				}
				resolve("timeout");
			}, budgetMs);
			w.onmessage = (event) => {
				if (event.data.type !== "done" || event.data.id !== id) return;
				clearTimeout(timer);
				resolve(event.data.ok ? "ok" : "error");
			};
			w.onerror = () => {
				clearTimeout(timer);
				w.terminate();
				if (worker === w) {
					worker = null;
					ready = null;
				}
				resolve("error");
			};
			w.postMessage({ id, text });
		});
	}

	async function pump(): Promise<void> {
		for (let job = waiting.shift(); job !== undefined; job = waiting.shift()) {
			running = job;
			let verdict: BudgetVerdict | null;
			if (!(await start()) || worker === null) {
				verdict = null;
			} else {
				verdict = await measure(worker, job.text);
				remember(job.text, verdict);
			}
			running = null;
			for (const resolve of job.resolvers) resolve(verdict);
		}
	}

	return {
		cached: (text) => cache.get(text),
		check(text) {
			const known = cache.get(text);
			if (known !== undefined) return { verdict: Promise.resolve(known), cancel() {} };
			let resolve!: (verdict: BudgetVerdict | null) => void;
			const verdict = new Promise<BudgetVerdict | null>((r) => {
				resolve = r;
			});
			const job =
				running?.text === text
					? running
					: (waiting.find((j) => j.text === text) ?? { text, resolvers: new Set() });
			job.resolvers.add(resolve);
			if (job !== running && !waiting.includes(job)) {
				waiting.push(job);
				if (running === null) void pump();
			}
			return {
				verdict,
				cancel() {
					job.resolvers.delete(resolve);
					const at = waiting.indexOf(job);
					if (at >= 0 && job.resolvers.size === 0) waiting.splice(at, 1);
				},
			};
		},
	};
}

/** 一条话此刻按什么显示：哪段文字（`text`）、什么结论。 */
export interface BudgetView {
	text: string;
	verdict: BudgetVerdict;
}

/**
 * 页面上一条话此刻的结论（纯函数，组件的 `useParseBudget` 用它，可以单测）：`known` 是**当前这段文字**已经量过的结论，`settled` 是这个组件
 * 上一次收到的结论（可能是更早的文字的）。返回 null 是当前这段文字还在量：先显示标了 `data-pending` 的纯文字。
 * 当前文字有结论就用它；当前文字没有结论、上一次是**别的文字**也没通过（`timeout`、`error`）时，不能沿用它（那会把还没量过的新文字
 * 当成最终回退）：还是 null；上一次通过了（`ok`）就先照那一段（量过的）显示，逐字出现时不闪。
 */
export function budgetView(
	text: string,
	known: BudgetVerdict | undefined,
	settled: BudgetView | null,
): BudgetView | null {
	if (known !== undefined) return { text, verdict: known };
	if (settled?.text === text) return settled;
	return settled?.verdict === "ok" ? settled : null;
}

let shared: Budget | null = null;

/** 页面用的那一个（懒创建）；没有 Worker 的环境（测试、很旧的浏览器）不拦。 */
export function sharedBudget(): Budget | null {
	if (typeof Worker === "undefined") return null;
	shared ??= createBudget(
		() =>
			new Worker(new URL("./markdown-budget.worker.tsx", import.meta.url), {
				type: "module",
			}) as unknown as BudgetWorker,
	);
	return shared;
}
