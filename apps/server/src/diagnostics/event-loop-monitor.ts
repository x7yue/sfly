// 性能测试专用的度量（#736）：在控制面进程里量事件循环被占住多久。
//
// **只在 `SFLY_PERF_EVENT_LOOP_PORT` 设置时**由 `control-plane.ts` 启动：不设时不建直方图、不开定时器、不打印，控制面和现在完全一样。
// 这不是产品 API，HTTP 契约守卫（`src/http/contract-route.ts` 的 `guardHttpContract`）要求产品路由都登记在契约里，
// 这些东西不该进契约；所以用独立的 `node:http` 服务，只监听 127.0.0.1，只在性能测试里存在。
//
// 端点：
//   `POST /reset`        清空直方图（一次测量开始之前调用）。
//   `GET /latency`       `{max_ms, p50_ms, p99_ms, mean_ms, count, resolution_ms}`。
//   `POST /block?ms=N`   在事件循环里同步忙等 N 毫秒（真的占住，不是 sleep），返回 `{blocked_ms}`：证明指标看得见——
//                        没有这一下，直方图里读不出长占用（性能项每次都拿它做仪器自检）。
//
// 量法：每 {@link EVENT_LOOP_RESOLUTION_MS} 毫秒一次的定时器，记下它比应到的时刻晚了多少（纳秒），直方图里就是这个值。
// 事件循环被同步占住时，这一轮定时器就迟到那么久，样本就是那个值；只等 I/O 不算（那时事件循环是空的）。空闲时样本是定时器
// 自身的抖动（本机实测 p50 约 2 毫秒、max 约 4 毫秒），看长占用要看 max。
//
// 成本（别让量具自己成为下一个 #736；本机 Apple M4 / Node 26.13.1，空进程挂同样的定时器跑 8 秒，读 `process.cpuUsage` 前后差值）：
// 10 毫秒一次，空闲时每秒约 100 次回调，每次约 70 微秒 CPU——其中直方图 `record` 只占约 6 微秒，其余是唤醒本身，折算约 0.6%
// 单核。换成 50 / 100 毫秒一次，每次唤醒仍是 72 / 78 微秒，总量跟间隔成反比降；想省只能放长间隔，代价是 max 的分辨率跟着变粗。
// 回调里只读一次 `performance.now()` 并记一个样本，不读库、不发请求、不做 IO；那 6 微秒的自耗会算进下一轮迟到（`last` 在这次
// 回调开头就取了），相对 50 毫秒的线可以忽略。只在 `SFLY_PERF_EVENT_LOOP_PORT` 设置时存在，不设时这些都不存在。
//
// 为什么不用 `node:perf_hooks` 的 `monitorEventLoopDelay`（#736 里试过，两个模式都不行，实测）：
//   - 默认的按间隔采样（`resolution: 10`）：同一个进程里忙等 2000 毫秒，max 仍只有 12 毫秒，看不到同步占用；
//     （忙等放在建好直方图、第一轮定时器之前时能看到一次，之后都看不到。）
//   - 按迭代采样（`samplePerIteration: true`）：能看到，但报不满——忙等 300 毫秒，连做 5 次 max 分别是
//     299.4、131.7、207.1、146.9、222.2 毫秒，仪器自检会在 250 毫秒的线上随机红。
// 自己数的定时器迟到稳定得多：同样忙等 300 毫秒，5 次 max 是 298.3、293.9、293.6、293.3、292.8 毫秒（少的几毫秒是
// 忙等开始时上一轮定时器已经过去的一部分）。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHistogram, type RecordableHistogram } from "node:perf_hooks";
import { systemClock } from "../clock.js";

/** 定时器的间隔（毫秒）：也就是空闲时能记到的最小延迟，和 max 的判定精度。 */
const EVENT_LOOP_RESOLUTION_MS = 10;
/** `/block` 忙等之后等多久再回话（毫秒）：让事件循环空出来、定时器把这次迟到记下来。 */
const BLOCK_SETTLE_MS = 20;
/** `/block` 最多让忙等多久（毫秒）：性能测试只用来做仪器自检，别拿它把控制面卡住一分钟。 */
const MAX_BLOCK_MS = 60_000;

/** `/latency` 的响应：直方图给的是纳秒，这里换算成毫秒。 */
interface EventLoopLatency {
	/** 一轮里事件循环最长被占住多久（纳秒 → 毫秒）。 */
	max_ms: number;
	p50_ms: number;
	p99_ms: number;
	mean_ms: number;
	/** 记了多少个样本（约等于经过的毫秒数除以 resolution）。 */
	count: number;
	/** 定时器的间隔（{@link EVENT_LOOP_RESOLUTION_MS}）。 */
	resolution_ms: number;
}

/** 起好的监控：`url` 是性能项请求用的地址。 */
export interface EventLoopMonitor {
	readonly url: string;
	close(): Promise<void>;
}

const NANOS_PER_MS = 1e6;

/** 直方图的样本换成毫秒；还没有样本时是 0（`mean` 在 0 个样本时是 NaN）。 */
const toMs = (nanos: number): number =>
	Number.isFinite(nanos) && nanos > 0 ? Math.round((nanos / NANOS_PER_MS) * 1000) / 1000 : 0;

/** 直方图当前的读数。 */
function latencyOf(histogram: RecordableHistogram): EventLoopLatency {
	return {
		max_ms: toMs(histogram.max),
		p50_ms: toMs(histogram.percentile(50)),
		p99_ms: toMs(histogram.percentile(99)),
		mean_ms: toMs(histogram.mean),
		count: histogram.count,
		resolution_ms: EVENT_LOOP_RESOLUTION_MS,
	};
}

/**
 * 在 127.0.0.1 的 `port` 上起事件循环延迟的监控（0 是让系统选一个空闲端口）。只在 `SFLY_PERF_EVENT_LOOP_PORT` 设置时调用。
 * 监听失败时抛出说明（带端口和错误码）：性能测试拿不到监控就直接失败，不静默跳过。
 */
export async function startEventLoopMonitor(port: number): Promise<EventLoopMonitor> {
	const histogram = createHistogram();
	/** 上一轮定时器到点的时刻（`performance.now()`，毫秒）。 */
	let last = performance.now();
	// 用控制面的时钟（#419）：生产和真实时间一样；这一项只在性能测试里才会有，手动时钟不会走到这里。
	const sampler = systemClock.setInterval(() => {
		const now = performance.now();
		const late = now - last - EVENT_LOOP_RESOLUTION_MS;
		if (late > 0) histogram.record(Math.round(late * NANOS_PER_MS));
		last = now;
	}, EVENT_LOOP_RESOLUTION_MS);
	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const method = request.method ?? "GET";
		const send = (status: number, body: unknown) => {
			const text = JSON.stringify(body);
			response.writeHead(status, {
				"content-type": "application/json",
				"content-length": Buffer.byteLength(text),
			});
			response.end(text);
		};
		if (method === "POST" && url.pathname === "/reset") {
			histogram.reset();
			last = performance.now();
			send(200, { ok: true });
			return;
		}
		if (method === "GET" && url.pathname === "/latency") {
			send(200, latencyOf(histogram));
			return;
		}
		if (method === "POST" && url.pathname === "/block") {
			const raw = url.searchParams.get("ms") ?? "";
			const ms = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
			if (!Number.isInteger(ms) || ms > MAX_BLOCK_MS) {
				send(400, { error: `ms 要是 0 到 ${MAX_BLOCK_MS} 之间的整数` });
				return;
			}
			// 同步忙等：这才是「事件循环被占住」，setTimeout 不是（它让出事件循环）。
			const until = performance.now() + ms;
			while (performance.now() < until) {
				// 空转。
			}
			// 让定时器把这一轮记下来再回话（否则读到的可能还是上一次的数）。
			systemClock.setTimeout(() => send(200, { blocked_ms: ms }), BLOCK_SETTLE_MS);
			return;
		}
		send(404, { error: "只认 POST /reset、GET /latency、POST /block?ms=N" });
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", (error: NodeJS.ErrnoException) => {
			reject(
				new Error(
					`性能测试的事件循环监控在 127.0.0.1:${port} 上起不来：${error.code ?? error.message}`,
				),
			);
		});
		server.listen(port, "127.0.0.1", () => resolve());
	});
	const actual = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${actual}`,
		close: async () => {
			sampler.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
