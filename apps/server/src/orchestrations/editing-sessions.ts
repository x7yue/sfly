import type { SessionRef } from "@sfly/schema";
import { and, desc, eq, inArray, ne, or } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { type orchestrations, sessionScenarios, sessions } from "../db/schema.js";

type OrchestrationRow = typeof orchestrations.$inferSelect;

/**
 * 正在改这个场景的会话（场景视图的 `editing_sessions`，#495）：没有结束、而且能写这个场景的会话——场景是它建的
 * （`orchestrations.session_id`），或者在它的勾选里（`session_scenarios`）；最近活动在前。只看库，不看请求。
 */
export async function editingSessions(db: Db | Tx, row: OrchestrationRow): Promise<SessionRef[]> {
	const granted = db
		.select({ id: sessionScenarios.sessionId })
		.from(sessionScenarios)
		.where(eq(sessionScenarios.orchestrationId, row.id));
	return db
		.select({ id: sessions.id, title: sessions.title })
		.from(sessions)
		.where(
			and(
				ne(sessions.status, "ended"),
				row.sessionId === null
					? inArray(sessions.id, granted)
					: or(eq(sessions.id, row.sessionId), inArray(sessions.id, granted)),
			),
		)
		.orderBy(desc(sessions.lastActivityAt), desc(sessions.id));
}
