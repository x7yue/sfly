import { create } from "@bufbuild/protobuf";
import {
	type ServerMessage,
	ServerMessageSchema,
	TelemetryAckSchema,
	TelemetryStreamsSchema,
} from "@sfly/proto";
import type { Clock, ClockTimer } from "../clock.js";

/**
 * 收 TelemetryAck 的一端：一条 Agent 连接，或者测试里替身。只用得上这三样：能力位、还在不在、能不能发。
 */
export interface TelemetryTarget {
	readonly telemetryAcks: boolean;
	readonly closed: boolean;
	send(message: ServerMessage): unknown;
}

/** 遥测的四路流，和 TelemetryStreams 的四个水位字段一一对应。 */
export type TelemetryStream = "logs" | "metrics" | "actions" | "summary";

/** 同一条连接里的 ack 最多每这么多毫秒发一条（#1166）：窗口内前进过的任务合并成一条，只带最新水位。 */
const TELEMETRY_ACK_INTERVAL_MS = 200;

/**
 * 每条连接最多留这么多个已结束任务的水位，用来兜住紧随结果之后的迟到遥测：被拒的批次也要回 ack，
 * 重生时用旧水位续上，不能倒退。结果发出之后的任务不再有新的遥测；重连时 Agent 先重发结果、再补发缓冲里的遥测，
 * 所以这些迟到批次都紧跟结果到来；超过上限的更早任务按「不会再发」丢掉，内存与 #flush 遍历的任务数都有上限。
 */
const RECENT_FINISHED_LIMIT = 1024;

/**
 * 最多记这么多个任务「最近一次推进水位的那条连接」（弱引用）：周期写库、任务结束之后按它补发 ack。
 * 超过上限时忘掉最早的——那之后它的 ack 由下一次上报或重连补上，只是多一次重放。
 */
const TRACKED_TASK_LIMIT = 4096;

type Streams = Record<TelemetryStream, bigint>;

/** 一个任务的当前水位。`attempt` 变了就是新的一次尝试，水位从头开始。 */
interface TaskWatermark {
	attempt: number;
	streams: Streams;
	/** 这个任务的水位在这次窗口里前进过：下一次 flush 要带上它。 */
	dirty: boolean;
	/** 结果已经处理并回了 Ack：这一轮 flush 之后从活动任务里收起来。 */
	finished: boolean;
}

interface ConnectionState {
	/** 还在执行的（以及刚结束、这一轮还没 flush 完的）任务。每个任务一条：永远是它最新的 attempt。 */
	tasks: Map<string, TaskWatermark>;
	/**
	 * 最近退役的任务的水位（有上限）：给结果之后、换代之后迟到的遥测续上旧水位。每个任务只留最近退役的一条，
	 * 它自己也带 dirty——退役之后水位还会前进，同样要在窗口里发出去；发完不删，还要接着给更晚到的批次续。
	 */
	finished: Map<string, TaskWatermark>;
	/** 这个窗口的发条；已经在等就复用，不每来一条遥测排一个新的。 */
	timer: ClockTimer | undefined;
}

const zero = (): Streams => ({ logs: 0n, metrics: 0n, actions: 0n, summary: 0n });

/**
 * 控制面对遥测的累计确认（#1166 A1）：记下每条连接每个任务每路流的水位，合并在一个窗口里发出去。
 *
 * 水位只在这里记，只在**最终处置之后**推进（存下来了，或者明确不要）：被拒的遥测也回 ack，否则它们会一直
 * 占着 Agent 的缓冲、每次重连都重放。ack 本身不被确认、丢了也不重发——下一次前进带着更高的水位，丢一条
 * 不影响正确性。
 *
 * 只对 Hello 里声明了 `telemetry_acks` 的连接做这些事：别的连接一个 ack 都不发，也不为它们记水位
 * （A1 之前的所有 Agent 都走这一条，行为和以前完全一样）。水位在内存里，跟着连接走：断开就没了，重连
 * 从 0 重新开始；重复的遥测由各条流自己的去重吸收。
 */
export class TelemetryAcks {
	readonly #states = new WeakMap<TelemetryTarget, ConnectionState>();
	/**
	 * 任务 → 最近一次推进它的水位的那条连接（弱引用，不留住连接）。周期写库、任务结束之后没有上报在手边，
	 * 按它补发 ack（{@link advanceForTask}）。连接对象还在、已经关了，就按关掉了处理（不发）。
	 */
	readonly #targets = new Map<string, { ref: WeakRef<TelemetryTarget>; attempt: number }>();
	readonly #clock: Clock;
	readonly #intervalMs: number;
	readonly #finishedLimit: number;
	readonly #onAckTooLarge: ((taskCount: number) => void) | undefined;

	constructor(deps: {
		clock: Clock;
		intervalMs?: number;
		/** 已结束任务水位表的条数上限；测试里调小，跑容量回收那条路。 */
		recentFinishedLimit?: number;
		/** ack 超过出站消息上限、没有发出去时调用（记一条日志用）。 */
		onAckTooLarge?: (taskCount: number) => void;
	}) {
		this.#clock = deps.clock;
		this.#intervalMs = deps.intervalMs ?? TELEMETRY_ACK_INTERVAL_MS;
		this.#finishedLimit = deps.recentFinishedLimit ?? RECENT_FINISHED_LIMIT;
		this.#onAckTooLarge = deps.onAckTooLarge;
	}

	/**
	 * 某个任务某路遥测已经最终处置到了 `seq`。内部取最大值，只升不降；`seq <= 0`（A1 期间的 Agent 都填 0）
	 * 不推进水位，也就不会因此发出任何 ack。
	 */
	advance(
		conn: TelemetryTarget,
		taskId: string,
		attempt: number,
		stream: TelemetryStream,
		seq: bigint,
	): void {
		if (!conn.telemetryAcks) return;
		if (seq <= 0n) return;
		const state = this.#state(conn);
		let task = state.tasks.get(taskId);
		if (task === undefined) {
			const finished = state.finished.get(taskId);
			if (finished !== undefined) {
				// 旧尝试的迟到批次丢弃：既不动水位，也不另建条目（同一任务的水位只前进不后退）。
				if (attempt < finished.attempt) return;
				if (attempt === finished.attempt) {
					// 同一次尝试的迟到（被拒的）遥测：用已经发出去的水位续上，不能从 0 重新开始。
					if (seq <= finished.streams[stream]) return;
					state.finished.delete(taskId);
					task = finished;
					task.finished = true;
					state.tasks.set(taskId, task);
				} else {
					state.finished.delete(taskId);
					task = { attempt, streams: zero(), dirty: false, finished: false };
					state.tasks.set(taskId, task);
				}
			} else {
				task = { attempt, streams: zero(), dirty: false, finished: false };
				state.tasks.set(taskId, task);
			}
		} else if (task.attempt !== attempt) {
			if (attempt < task.attempt) {
				// 更早尝试的迟到批次：当前水位永远归最新的尝试（tasks 里一个任务只有一条）。旧尝试已经退役、
				// 水位表里还认着它，就把这笔推进去、在窗口里补一条 ack——不确认的话 Agent 队头那条旧 attempt
				// 的条目永远释放不了，把后面所有任务的遥测一起堵住。没认过它（比如它的 ingest 还在写库时，
				// 新尝试已经经 advanceForTask 先进了 tasks）也要为它立一条 finished 条目、照常回 ack；
				// 只有 finished 里认着的是另一次尝试（或序号没前进）才丢弃：只升不降。
				let retired = state.finished.get(taskId);
				if (retired === undefined) {
					retired = { attempt, streams: zero(), dirty: false, finished: true };
					state.finished.set(taskId, retired);
				} else if (retired.attempt !== attempt) {
					return;
				}
				if (seq <= retired.streams[stream]) return;
				retired.streams[stream] = seq;
				retired.dirty = true;
				this.#trimFinished(state);
				this.#remember(taskId, attempt, conn);
				this.#schedule(conn, state);
				return;
			}
			// 换代：旧尝试还没发出去的水位必须先发出去（#retire 会把它清成 false），否则它在 Agent 缓冲里的
			// 最后一条永远等不到覆盖它的 ack。旧条目可能已经 finished（结果先到、还没 flush）——#flush 会把它
			// 连同水位一起带走并退役，下面再 #retire 一次是幂等的。
			this.#flush(conn, state);
			this.#retire(state, conn, taskId, task);
			task = { attempt, streams: zero(), dirty: false, finished: false };
			state.tasks.set(taskId, task);
		}
		if (seq <= task.streams[stream]) return;
		task.streams[stream] = seq;
		task.dirty = true;
		this.#remember(taskId, attempt, conn);
		this.#schedule(conn, state);
	}

	/** 这个窗口的发条：已经在等就复用，不每来一条遥测排一个新的。 */
	#schedule(conn: TelemetryTarget, state: ConnectionState): void {
		if (state.timer !== undefined) return;
		const timer = this.#clock.setTimeout(() => {
			state.timer = undefined;
			this.#flush(conn, state);
		}, this.#intervalMs);
		timer.unref();
		state.timer = timer;
	}

	/**
	 * 记下这个任务这次尝试的遥测是从哪条连接来的（#1166）：周期写库、任务结束之后没有上报在手边，
	 * 也要按它回 ack。没有声明能力的连接不记（也不会给它发 ack）。
	 */
	track(conn: TelemetryTarget, taskId: string, attempt: number): void {
		if (!conn.telemetryAcks) return;
		this.#remember(taskId, attempt, conn);
	}

	/**
	 * 没有连接在手边时推进水位（#1166）：周期写库、任务结束之后，按这个任务最近一次上报所用的那条连接回 ack。
	 * 那条连接的对象已经回收就什么都不做——重连之后 Agent 会重发，ingest 的早退路径用库里的水位补上 ack。
	 */
	advanceForTask(taskId: string, attempt: number, stream: TelemetryStream, seq: bigint): void {
		const conn = this.#targets.get(taskId)?.ref.deref();
		if (conn === undefined) return;
		this.advance(conn, taskId, attempt, stream, seq);
	}

	/**
	 * 任务的结果已经处理并回了 Ack：把它从活动任务里收起来，下一次 flush 把还没发出的最后水位带走。
	 * 只清理和这次尝试相同的条目；更早尝试的迟到结果不碰当前水位。已结束的任务放在有上限的 finished 表里，
	 * 结果之后迟到的遥测（被拒的业务、重连补发）再来时用旧水位续上，不会发出倒退的 ack。
	 */
	finish(conn: TelemetryTarget, taskId: string, attempt: number): void {
		if (!conn.telemetryAcks) return;
		const state = this.#states.get(conn);
		if (state === undefined) return;
		const task = state.tasks.get(taskId);
		if (task === undefined || task.attempt !== attempt) return;
		task.finished = true;
		if (task.dirty) return;
		state.tasks.delete(taskId);
		this.#retire(state, conn, taskId, task);
	}

	#state(conn: TelemetryTarget): ConnectionState {
		let state = this.#states.get(conn);
		if (state === undefined) {
			state = { tasks: new Map(), finished: new Map(), timer: undefined };
			this.#states.set(conn, state);
		}
		return state;
	}

	/** 记下这个任务最近一次推进水位用的连接（弱引用）：周期写库、任务结束之后按它补发 ack。 */
	#remember(taskId: string, attempt: number, conn: TelemetryTarget): void {
		const known = this.#targets.get(taskId);
		// 更早的尝试不收（迟到的重复批次）：当前水位只跟新的一次尝试走。
		if (known !== undefined && known.attempt > attempt) return;
		this.#targets.delete(taskId);
		this.#targets.set(taskId, { ref: new WeakRef(conn), attempt });
		if (this.#targets.size <= TRACKED_TASK_LIMIT) return;
		const oldest = this.#targets.keys().next().value;
		if (oldest !== undefined) this.#targets.delete(oldest);
	}

	/**
	 * 把一条任务的水位收进 finished 表，给之后迟到的遥测续上。**先冲再顶**：同 taskId 的上一条还留着没发出去的
	 * 水位（换代、结束都会走到这里）就先把它发出去——`delete` + `set` 会顶掉它，等不到 ack 的条目会永远堵在
	 * Agent 的队头，而这看起来就像正常的容量回收。逐出同样跳过 dirty 的条目（全都在等确认时允许临时超出上限，
	 * 下一个窗口的 flush 会把它们清空）。
	 */
	#retire(
		state: ConnectionState,
		conn: TelemetryTarget,
		taskId: string,
		task: TaskWatermark,
	): void {
		const previous = state.finished.get(taskId);
		if (previous !== undefined && previous !== task && previous.dirty && !conn.closed) {
			this.#send(conn, [{ taskId, task: previous }]);
		}
		task.finished = true;
		task.dirty = false;
		state.finished.delete(taskId);
		state.finished.set(taskId, task);
		this.#trimFinished(state);
	}

	/** 把 finished 表收回上限之内：跳过还在等确认（dirty）的条目；全是 dirty 时允许临时超出，下一个窗口 flush 清掉。 */
	#trimFinished(state: ConnectionState): void {
		while (state.finished.size > this.#finishedLimit) {
			const oldest = [...state.finished].find(([, entry]) => !entry.dirty)?.[0];
			if (oldest === undefined) break;
			state.finished.delete(oldest);
		}
	}

	/** 把窗口内前进过的任务合成一条 TelemetryAck 发出去。没有前进过就不发（不发空消息）。 */
	#flush(conn: TelemetryTarget, state: ConnectionState): void {
		// 连接已经没了：水位跟着连接一起丢掉，不需要收尾。
		if (conn.closed) return;
		const pending = new Map<string, { taskId: string; task: TaskWatermark }>();
		for (const [taskId, task] of state.tasks) {
			if (task.dirty) pending.set(`${taskId}\u0000${task.attempt}`, { taskId, task });
			if (task.finished) {
				state.tasks.delete(taskId);
				this.#retire(state, conn, taskId, task);
			}
		}
		// 已经退役的旧尝试：水位在退役之后还前进过（迟到批次），同样在这一轮带走，条目留着继续给更晚的批次续。
		for (const [taskId, task] of state.finished) {
			if (task.dirty) pending.set(`${taskId}\u0000${task.attempt}`, { taskId, task });
		}
		this.#send(conn, [...pending.values()]);
	}

	#send(conn: TelemetryTarget, tasks: Array<{ taskId: string; task: TaskWatermark }>): void {
		if (tasks.length === 0) return;
		const streams = tasks.map(({ taskId, task }) => {
			task.dirty = false;
			// 四路都带上当前水位：没前进过的流是 0，说的就是「这条连接里还没有一条被最终处置」。
			return create(TelemetryStreamsSchema, {
				taskId,
				attempt: task.attempt,
				logs: task.streams.logs,
				metrics: task.streams.metrics,
				actions: task.streams.actions,
				summary: task.streams.summary,
			});
		});
		// ack 丢了由下一次前进补上；连接关了水位也跟着丢掉。超过出站上限时至少记一条日志，免得静默消失。
		const outcome = conn.send(
			create(ServerMessageSchema, {
				body: { case: "telemetryAck", value: create(TelemetryAckSchema, { streams }) },
			}),
		);
		if (outcome === "too_large") this.#onAckTooLarge?.(streams.length);
	}
}
