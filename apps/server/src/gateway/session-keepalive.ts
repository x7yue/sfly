/**
 * 控制面一侧的连接保活：每个 HTTP/2 会话一个探测循环，定期发一个 PING，应答没有按时回来就销毁这个会话
 * （之后走现有的断线路径，见 ./agent-gateway.ts）。不查库，不属于周期任务。
 *
 * 回调绑定的是会话对象，不是 Agent 名：循环只持有这一个会话，只销毁它。同名新连接登记之后，旧会话迟到的超时不会关掉新连接。
 */

import type { KeepaliveClock, TimingSource } from "./probe-timing.js";
import type { SourceLogLimit } from "./source-log-limit.js";

/** 两次探测之间的间隔（上一轮应答之后开始算）。 */
export const KEEPALIVE_INTERVAL_MS = 10_000;
/** 一次探测等应答的时间（控制面自己没有及时处理的时间不算）。 */
export const KEEPALIVE_TIMEOUT_MS = 10_000;
/** 单次探测的最长等待：不论观测怎么说都销毁，防止观测本身出错而一直不判。 */
export const PROBE_HARD_CAP_MS = 60_000;

/** 保活要用到的会话的几个方法（`http2.ServerHttp2Session` 的子集，测试里换成假的）。 */
export interface ProbedSession {
	ping(callback: (error: Error | null) => void): boolean;
	destroy(): void;
	once(event: "close", listener: () => void): unknown;
}

export interface KeepaliveOptions {
	/** 默认 {@link KEEPALIVE_INTERVAL_MS}。 */
	intervalMs?: number;
	/** 默认 {@link KEEPALIVE_TIMEOUT_MS}。 */
	timeoutMs?: number;
	/** 默认真实的时钟和定时器。 */
	clock?: KeepaliveClock;
	/** 默认网关自己起的观测（监听成功之后开始、关闭时停）。 */
	timing?: TimingSource;
}

export interface KeepaliveSettings {
	intervalMs: number;
	timeoutMs: number;
	hardCapMs: number;
	clock: KeepaliveClock;
}

/**
 * 开始探测这个会话。会话关闭时循环结束、定时器清掉；`onDestroyed` 在探测失败、销毁会话之前调用一次。
 */
export function startSessionKeepalive(
	session: ProbedSession,
	timing: TimingSource,
	settings: KeepaliveSettings,
	onDestroyed?: () => void,
): void {
	const { intervalMs, timeoutMs, hardCapMs, clock } = settings;
	let closed = false;
	/** 当前这一轮的序号：旧一轮迟到的回调看到序号不一样就忽略。 */
	let round = 0;
	let timer: unknown;

	const stopTimer = () => {
		if (timer !== undefined) clock.clear(timer);
		timer = undefined;
	};
	const dispose = () => {
		closed = true;
		round++;
		stopTimer();
	};
	session.once("close", dispose);

	const schedule = () => {
		stopTimer();
		timer = clock.set(probe, intervalMs);
	};

	const probe = () => {
		if (closed) return;
		const mine = ++round;
		const sentAt = clock.now();
		let accepted: boolean;
		try {
			accepted = session.ping((error) => {
				// 旧一轮、会话已经关了、或会话因销毁而带错回来：不判这一轮。
				if (closed || mine !== round || error) return;
				schedule();
			});
		} catch {
			// 会话已经不能发 PING（正在关）：循环结束，关闭事件会清理。
			return;
		}
		if (!accepted) return;
		const wait = (ms: number) => {
			stopTimer();
			timer = clock.set(() => expire(mine, sentAt), ms);
		};
		const expire = (which: number, since: number) => {
			if (closed || which !== round) return;
			const now = clock.now();
			const elapsed = now - since;
			// 扣掉没有被及时处理的时间之后还不够：继续等；单次探测有上限。
			const awake = timing.awakeMs(since, now);
			if (elapsed < hardCapMs && awake < timeoutMs) {
				timer = clock.set(
					() => expire(which, since),
					Math.min(timeoutMs - awake, hardCapMs - elapsed),
				);
				return;
			}
			dispose();
			onDestroyed?.();
			session.destroy();
		};
		wait(timeoutMs);
	};

	schedule();
}

/** 保活销毁了一条连接时写的那一行日志：同一个来源 10 秒一行，带上省掉的次数。 */
export function keepaliveLog(
	limit: SourceLogLimit,
	log: (message: string) => void,
	now: () => number,
): (event: { source: string }) => void {
	return ({ source }) => {
		const admitted = limit.admit(source, now());
		if (admitted === undefined) return;
		const skipped = admitted.suppressed > 0 ? `（之前还有 ${admitted.suppressed} 次没有写）` : "";
		log(`sfly: 来源地址 ${source} 的连接没有应答探测，关闭这条连接${skipped}`);
	};
}
