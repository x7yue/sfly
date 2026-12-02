import type { Clock } from "./clock.js";
import { ABORT_MARK_LIMIT, ABORT_MARK_TTL_MS } from "./session-options.js";
import type { SessionManager } from "./sessions.js";

/**
 * 中止记号（协议「一轮的状态」）：每个会话一个只增不减的轮次，轮次不大于它的 `prompt` 都以 `stopped` 结束
 * （{@link SessionManager.abort} 提高，{@link SessionManager.prompt} 查）。过期和上限只为不让记号无限增长。
 */
export class AbortMarks {
	/** 会话 ID → 中止到第几轮。按最近一次提高的先后排，满了丢最早的。 */
	readonly #abortMarks = new Map<string, { turn: number; at: number }>();

	constructor(private readonly clock: Clock) {}

	/** 中止到第几轮（没有、过期了是 0）。 */
	get(sessionId: string): number {
		const mark = this.#abortMarks.get(sessionId);
		if (!mark) return 0;
		if (this.clock.now() - mark.at > ABORT_MARK_TTL_MS) {
			this.#abortMarks.delete(sessionId);
			return 0;
		}
		return mark.turn;
	}

	/** 把记号提到 `turn`：只增不减（已经不小于它时不变，也不刷新过期）；总数有上限（满了丢最早的）。 */
	raise(sessionId: string, turn: number): void {
		if (this.get(sessionId) >= turn) return;
		this.#abortMarks.delete(sessionId);
		this.#abortMarks.set(sessionId, { turn, at: this.clock.now() });
		while (this.#abortMarks.size > ABORT_MARK_LIMIT) {
			const oldest = this.#abortMarks.keys().next().value as string;
			this.#abortMarks.delete(oldest);
		}
	}

	/** 现在留着的记号数。 */
	get size(): number {
		return this.#abortMarks.size;
	}
}
