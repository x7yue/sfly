/** 中止记号（协议「一轮的状态」，会话管理 sessions.ts 用）。 */

	/** 中止记号：会话 ID → 中止到第几轮（见 {@link abort}）。按最近一次提高的先后排，满了丢最早的。 */
	readonly #abortMarks = new Map<string, { turn: number; at: number }>();

	/** 中止记号：中止到第几轮（没有、过期了是 0）。 */
	#mark(sessionId: string): number {
		const mark = this.#abortMarks.get(sessionId);
		if (!mark) return 0;
		if (this.#clock.now() - mark.at > ABORT_MARK_TTL_MS) {
			this.#abortMarks.delete(sessionId);
			return 0;
		}
		return mark.turn;
	}

	/** 把记号提到 `turn`：只增不减（已经不小于它时不变，也不刷新过期）；总数有上限（满了丢最早的）。 */
	#raiseMark(sessionId: string, turn: number): void {
		if (this.#mark(sessionId) >= turn) return;
		this.#abortMarks.delete(sessionId);
		this.#abortMarks.set(sessionId, { turn, at: this.#clock.now() });
		while (this.#abortMarks.size > ABORT_MARK_LIMIT) {
			const oldest = this.#abortMarks.keys().next().value as string;
			this.#abortMarks.delete(oldest);
		}
	}
