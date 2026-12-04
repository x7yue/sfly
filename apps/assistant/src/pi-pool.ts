import type { Clock } from "./clock.js";
import { IDLE_RECLAIM_MS } from "./session-options.js";
import type { Session } from "./session-state.js";

export interface PiPoolDeps {
	/** 所有会话（{@link PiPool} 只读它们的一轮、`pi`、`lastActive` 和 `idleTimer`）。 */
	sessions: ReadonlyMap<string, Session>;
	maxProcesses: number;
	clock: Clock;
	log: (message: string) => void;
}

/**
 * 整个助手服务的 pi 进程：同时活着的数量有上限，到了上限关最久没用的空闲进程，空闲久了回收（#545）。每个会话自己的进程的
 * 归属在 {@link SessionPi}；这里只管跨会话的事，和哪一轮在做无关，没有回调。
 *
 * - 同时活着的 pi 进程数有上限（{@link MAX_PROCESSES}）。到了上限时，先关掉最久没用的**空闲**进程（关 stdin：它没有在做的
 *   一轮，#539 第 8 题）；没有空闲的就拒绝（503 `process_limit`，控制面把这一轮记成 `failed`）。为了回收而关 stdin 只对空闲的
 *   进程做（一轮进行中关了，pi 不等这一轮做完）。
 * - **闲置回收**：会话没有在做的一轮（没有在做、在停止的，也没有排队的插话：它们都属于一轮，`turn_end` 发出之前这一轮就还在）、
 *   {@link IDLE_RECLAIM_MS} 没有收到发给它的命令（`prompt`、`steer`、`abort`、`end` 都算，最后一轮结束的时刻也算）就关掉它的
 *   pi 进程，走和「到了上限关最久没用的空闲进程」同一条路（{@link PiPool.close}：关 stdin，10 秒后 SIGTERM，再 10 秒后
 *   SIGKILL）。关到一半（stdin 已关、进程还没退出）来了新的命令：`prompt` 登记之后等旧进程退出再用同一条启动命令起新的
 *   （{@link SessionPi.waitRetired}：不往关掉的 stdin 写，不同时有两个 pi 写同一个会话文件），最多等
 *   {@link ASSISTANT_STOP_WAIT_MS}，等不到这一轮以 `failed` 结束；别的命令照常回应（`steer` 因为没有一轮在做回 409）。
 */
export class PiPool {
	/** 助手服务在退出：不再挂回收的计时。 */
	#stopped = false;

	constructor(private readonly deps: PiPoolDeps) {}

	/** 同时活着的 pi 进程数的上限。 */
	get max(): number {
		return this.deps.maxProcesses;
	}

	/**
	 * 算进上限的 pi 进程：活着的、正在退出的（被关掉的空闲进程、SIGKILL 之后还没退出的，退出之前），以及一轮已经开始、进程
	 * 还在起的（占一个位置，并发的几句话不会一起越过上限）。
	 */
	get active(): number {
		let count = 0;
		for (const s of this.deps.sessions.values()) {
			count += s.pi.retiring;
			const process = s.pi.process;
			if (process ? !process.exited : s.turn && !s.turn.ended) count += 1;
		}
		return count;
	}

	/**
	 * 这个会话要起一个新的 pi 进程，上限放得下吗（`prompt` 在登记之前问）：这个会话自己正在退出的旧进程算在 {@link active} 里，但
	 * 新的进程要等它退出才起，两个不会同时活着，算一个；满了先关最久没用的空闲进程，关了一个也算放得下。
	 */
	admit(session: Session): boolean {
		return this.active - session.pi.retiring < this.deps.maxProcesses || this.#evictIdle();
	}

	/** 这个会话收到了一条命令（或者一轮结束了）：空闲计时从这一刻重新算，也是「最久没用」的依据。 */
	touch(session: Session): void {
		session.lastActive = this.deps.clock.now();
	}

	/**
	 * 空闲的进程挂上回收的计时（一轮结束时调用）：`lastActive` 加 {@link IDLE_RECLAIM_MS} 到点。之后收到命令时不动计时，到点时
	 * 看 `lastActive`：新了就按剩下的时间再挂。
	 */
	arm(session: Session): void {
		this.disarm(session);
		if (this.#stopped || !this.#isIdle(session)) return;
		const wait = Math.max(0, session.lastActive + IDLE_RECLAIM_MS - this.deps.clock.now());
		session.idleTimer = this.deps.clock.setTimeout(() => this.#due(session), wait);
	}

	/** 清掉这个会话回收的计时。 */
	disarm(session: Session): void {
		this.deps.clock.clearTimeout(session.idleTimer);
		session.idleTimer = undefined;
	}

	/**
	 * 关掉这个会话的 pi 进程（{@link SessionPi.close}）：**只用于空闲的进程**，并清掉回收的计时。闲置回收、到了上限关最久没用的
	 * 空闲进程、换工作区、结束会话都走这一条。
	 */
	close(session: Session): void {
		this.disarm(session);
		session.pi.close();
	}

	/** 助手服务退出：清掉全部回收的计时，不再挂新的。 */
	stop(): void {
		this.#stopped = true;
		for (const session of this.deps.sessions.values()) this.disarm(session);
	}

	/** 有活着的 pi 进程、没有在做的、在停止的一轮：可以回收。 */
	#isIdle(session: Session): boolean {
		return session.pi.alive && !session.turn && !session.stopping;
	}

	/** 回收的计时到了：还空闲、也确实有 {@link IDLE_RECLAIM_MS} 没收到命令才回收；有一轮在做或者来过命令的，不动或者按剩下的时间再挂。 */
	#due(session: Session): void {
		session.idleTimer = undefined;
		if (this.#stopped || !this.#isIdle(session)) return;
		if (this.deps.clock.now() - session.lastActive < IDLE_RECLAIM_MS) {
			this.arm(session);
			return;
		}
		this.deps.log(
			`会话 ${session.id}：${IDLE_RECLAIM_MS / 60_000} 分钟没有收到命令，回收 pi 进程（下一条命令从会话文件恢复）`,
		);
		this.close(session);
	}

	/** 关掉最久没用的空闲 pi 进程（没有在做、在停止的一轮，关 stdin 安全）；关了一个返回 true。 */
	#evictIdle(): boolean {
		const idle = [...this.deps.sessions.values()]
			.filter((s) => this.#isIdle(s))
			.sort((a, b) => a.lastActive - b.lastActive)[0];
		if (!idle) return false;
		this.close(idle);
		return true;
	}
}
