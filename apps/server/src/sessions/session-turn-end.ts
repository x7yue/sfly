import type { Clock } from "../clock.js";
import type { SessionRow, SessionStore } from "./session-store.js";

/** 控制面自己结束第 `turn` 轮：补一条 `turn_end`（会话回到空闲和它在同一个事务里；这一轮已经有结局时也照样改回空闲）。 */
export async function endTurn(
	deps: { sessions: SessionStore; clock: Clock },
	session: SessionRow,
	turn: number,
	outcome: "stopped" | "interrupted",
	reason: string,
): Promise<void> {
	const { sessions, clock } = deps;
	await sessions.appendTurnEnd(session.id, {
		type: "turn_end",
		turn,
		outcome,
		reason,
		duration_ms: Math.max(0, clock.now().getTime() - session.lastActivityAt.getTime()),
	});
}
