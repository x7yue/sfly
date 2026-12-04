import type { Clock } from "../clock.js";
import { effectiveTurn, type SessionStore } from "./session-store.js";
import { endTurn } from "./session-turn-end.js";

/**
 * 一个「在做」的会话多久没有持久事件，就当作这一轮中断了（毫秒）：一轮最长 20 分钟（#540），留出余量。
 * 控制面崩溃或重启、助手服务没有回话时，没有人会写这一轮的 `turn_end`，会话永远停在「在做」，
 * 这个项目就再也开不了新的一轮（同一个项目同一时刻只跑一轮）：这是兜底。断线之后的续传和助手服务重启之后的中断由事件连接的
 * `hello` 处理（#545，`SessionService.assistantRestarted`）；**事件连接连不上的时候兜底不动**：连不上不等于这一轮没在做。
 */
const STALE_TURN_MS = 30 * 60 * 1000;

/** 助手服务重启了，在做的会话补的 `interrupted` 的原因（协议和 #545 写定的这一句）。 */
const ASSISTANT_RESTARTED_REASON =
	"助手服务重启了；工作区和已经触发的运行不受影响，说一句话可以接着做";

/** 控制面和助手服务断开太久、错过的事件已经补不回来时，在做的会话里写的 `events_lost` 提示。 */
const EVENTS_LOST_MESSAGE = "控制面和助手服务断开太久，这一段过程没有记下";

/**
 * 助手服务重启、断线之后对会话的收拾（#545）：兜底、事件连接连上的时刻、重启补结局、缺口提示。自己的状态只有 `#connectedAt`，
 * 不读不写会话服务（`SessionService`）交接、排队、停止的任何状态：那些先后靠它里面同一个对象同步改，这里不参与。
 */
export class SessionRecovery {
	/**
	 * 事件连接最近一次连上（`hello` 处理完）的时刻（毫秒，控制面的时钟）：兜底的 30 分钟从它算起（`SessionService.expireStale`）。
	 * 没连上过（或没有配置助手服务）时是 undefined。
	 */
	#connectedAt: number | undefined;

	constructor(
		private readonly deps: {
			sessions: SessionStore;
			clock: Clock;
			/** 事件连接此刻连着没有（`SessionServiceDeps.assistantConnected`）；没有配置助手服务时不传。 */
			assistantConnected?: () => boolean;
		},
	) {}

	/**
	 * 兜底：在做的会话超过 {@link STALE_TURN_MS} 没有动静（按控制面自己的时钟记的 `last_activity_at`，助手服务的时钟偏了
	 * 也不影响），补一条结局为 `interrupted` 的 `turn_end`，会话回到空闲，项目才能再开始新的一轮。控制面启动时和之后
	 * 周期性地调用。返回补了几个。
	 */
	async expireStale(): Promise<number> {
		const { sessions, clock } = this.deps;
		// 连不上助手服务：安静是正常的，不判中断（见 `SessionServiceDeps.assistantConnected`）。
		if (this.deps.assistantConnected && !this.deps.assistantConnected()) return 0;
		const before = clock.now().getTime() - STALE_TURN_MS;
		// 30 分钟按 max(最近的动静, 事件连接最近一次连上的时刻) 算：控制面停机很久（或断开很久）之后连上，助手服务那边这一段时间里做完的事件
		// 还在补发的路上，会话的 `last_activity_at` 因此是旧的，不能在连上的下一刻就把它们判成中断，补发的结局随后又因为这一轮已经结束被丢掉
		// （#764 审查的探针 P2）。连上之后 30 分钟内没有会话会被判中断；一轮最长 20 分钟，助手服务自己会结束它。
		if (this.#connectedAt !== undefined && this.#connectedAt >= before) return 0;
		const stale = await sessions.staleRunning(new Date(before));
		for (const session of stale) {
			await endTurn(
				this.deps,
				session,
				effectiveTurn(session),
				"interrupted",
				"这一轮超过 30 分钟没有收到助手服务的消息，按中断处理（控制面或助手服务可能重启过）",
			);
		}
		return stale.length;
	}

	/**
	 * 事件连接连上了（`hello` 处理完、`AssistantConnection.connected` 已经是真，每次连上都调，包括控制面刚启动的第一次）：记下时刻，
	 * 再开始排队的会话。事件流没连上时不开始新的一轮（{@link AssistantReadiness.ready}），所以控制面启动时的 `startWaiting`、
	 * 助手服务重启补结局触发的开始都发生在连上之前，被挡掉了；这里补一次，不让它们等一分钟后兜底的扫描。
	 */
	async connected(startWaiting: () => Promise<unknown>): Promise<void> {
		this.#connectedAt = this.deps.clock.now().getTime();
		await startWaiting();
	}

	/**
	 * 助手服务重启了（事件连接的 `hello` 里的纪元和控制面记着的不同，#545）：pi 进程随助手服务结束，这些会话这一轮没有人会带回结局。
	 * `candidates` 是连接断开那一刻在做的会话（会话 → 轮次）：只结束其中**还是同一轮**的——连接断开之后才开始的一轮是在新的助手服务上
	 * 开始的（用户在助手服务回来、事件连接还没重连上的这段时间说了话），它没有被打断。没有 `candidates`（不知道）时一个也不结束，
	 * 留给兜底。每个会话补一条 `interrupted` 的 `turn_end`、改回空闲（和一般的 `turn_end` 一样先为没有确认送到的插话补
	 * `steer_dropped`），排队的接着开始（`onTurnEnd`，按 #544 的规则）；工作区和已经触发的运行不受影响，说一句话可以接着做。
	 * 返回结束了几个。
	 */
	async assistantRestarted(candidates: ReadonlyMap<string, number> | undefined): Promise<number> {
		if (candidates === undefined) return 0;
		let ended = 0;
		for (const session of await this.deps.sessions.allRunning()) {
			const turn = effectiveTurn(session);
			if (candidates.get(session.id) !== turn) continue;
			await endTurn(this.deps, session, turn, "interrupted", ASSISTANT_RESTARTED_REASON);
			ended++;
		}
		return ended;
	}

	/**
	 * 控制面和助手服务断开太久，错过的事件已经被助手服务挤出了缓冲（纪元相同、`hello.gap` 为真，#545）：在做的会话各补一条
	 * `events_lost` 的提示，照常接着收。返回写了几条。
	 */
	async assistantEventsLost(): Promise<number> {
		let written = 0;
		for (const session of await this.deps.sessions.allRunning()) {
			await this.deps.sessions.append(session.id, {
				type: "notice",
				kind: "events_lost",
				message: EVENTS_LOST_MESSAGE,
			});
			written++;
		}
		return written;
	}
}
