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

type Streams = Record<TelemetryStream, bigint>;

/** 一个任务的当前水位。`attempt` 变了就是新的一次尝试，水位从头开始。 */
interface TaskWatermark {
	attempt: number;
	streams: Streams;
	/** 这个任务的水位在这次窗口里前进过：下一次 flush 要带上它。 */
	dirty: boolean;
}

interface ConnectionState {
	tasks: Map<string, TaskWatermark>;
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
	readonly #clock: Clock;
	readonly #intervalMs: number;

	constructor(deps: { clock: Clock; intervalMs?: number }) {
		this.#clock = deps.clock;
		this.#intervalMs = deps.intervalMs ?? TELEMETRY_ACK_INTERVAL_MS;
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
		if (task === undefined || task.attempt !== attempt) {
			task = { attempt, streams: zero(), dirty: false };
			state.tasks.set(taskId, task);
		}
		if (seq <= task.streams[stream]) return;
		task.streams[stream] = seq;
		task.dirty = true;
		if (state.timer !== undefined) return;
		const timer = this.#clock.setTimeout(() => {
			state.timer = undefined;
			this.#flush(conn, state);
		}, this.#intervalMs);
		timer.unref();
		state.timer = timer;
	}

	#state(conn: TelemetryTarget): ConnectionState {
		let state = this.#states.get(conn);
		if (state === undefined) {
			state = { tasks: new Map(), timer: undefined };
			this.#states.set(conn, state);
		}
		return state;
	}

	/** 把窗口内前进过的任务合成一条 TelemetryAck 发出去。没有前进过就不发（不发空消息）。 */
	#flush(conn: TelemetryTarget, state: ConnectionState): void {
		// 连接已经没了：水位跟着连接一起丢掉，不需要收尾。
		if (conn.closed) return;
		const streams = [];
		for (const [taskId, task] of state.tasks) {
			if (!task.dirty) continue;
			task.dirty = false;
			// 四路都带上当前水位：没前进过的流是 0，说的就是「这条连接里还没有一条被最终处置」。
			streams.push(
				create(TelemetryStreamsSchema, {
					taskId,
					attempt: task.attempt,
					logs: task.streams.logs,
					metrics: task.streams.metrics,
					actions: task.streams.actions,
					summary: task.streams.summary,
				}),
			);
		}
		if (streams.length === 0) return;
		// 发送结果不管：ack 丢了由下一次前进补上；连接关了水位也跟着丢掉。
		conn.send(
			create(ServerMessageSchema, {
				body: { case: "telemetryAck", value: create(TelemetryAckSchema, { streams }) },
			}),
		);
	}
}
