import { and, eq } from "drizzle-orm";
import { userScopes } from "../auth/scopes.js";
import type { Tx } from "../db/database.js";
import { projectMembers, sessionFeishuBots, sessions, users } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";

/**
 * 会话触发的运行只往会话勾选了的机器人发消息（#495，设计评论第 5 节）：运行通知和 `ctx.notify` 写进发送队列之前都问这里。
 * 不是会话触发的运行（`sessionId` 是 null）一律可以发。会话触发的，两条都满足才发：
 * 1. 会话的发起人此刻在运行的项目里有「运行」范围：被停用、移出项目、降为只读都不发，不管会话结没结束；
 * 2. 机器人在会话此刻的勾选里（`session_feishu_bots`）。会话结束之后勾选不能再改（`PUT /sessions/:id/grants` 回 409），
 *    表里就是结束那一刻的勾选。
 *
 * 判断用的是入队这一刻的勾选，不是触发时的快照：运行中途撤掉的机器人之后不再发，已经入队的照常投递（不再检查）。
 * 机器人在不在运行的项目里由调用方照旧核对（`registeredBots`）。
 *
 * 返回不能发的原因（`notSent` 是运行通知「未发送：…」的短说法，`message` 是写进任务日志的整句）；可以发时是 undefined。
 */
export async function sessionNotifyProblem(
	tx: Tx,
	run: { sessionId: string | null; projectId: ProjectId },
	bot: string,
): Promise<{ notSent: string; message: string } | undefined> {
	if (run.sessionId === null) return undefined;
	const [row] = await tx
		.select({
			userId: sessions.createdByUserId,
			disabledAt: users.disabledAt,
			isPlatformAdmin: users.isPlatformAdmin,
			role: projectMembers.role,
			granted: sessionFeishuBots.botName,
		})
		.from(sessions)
		.leftJoin(users, eq(users.id, sessions.createdByUserId))
		.leftJoin(
			projectMembers,
			and(
				eq(projectMembers.userId, sessions.createdByUserId),
				eq(projectMembers.projectId, run.projectId),
			),
		)
		.leftJoin(
			sessionFeishuBots,
			and(eq(sessionFeishuBots.sessionId, sessions.id), eq(sessionFeishuBots.botName, bot)),
		)
		.where(eq(sessions.id, run.sessionId));
	const mayRun =
		row !== undefined &&
		row.userId !== null &&
		row.disabledAt === null &&
		userScopes({ isPlatformAdmin: row.isPlatformAdmin ?? false }, row.role ?? null).includes("run");
	if (!mayRun) {
		return {
			notSent: "会话的发起人没有「运行」范围",
			message:
				"这次运行是会话触发的，会话的发起人此刻在这个项目里没有「运行」范围（被停用、移出项目或降为只读），会话触发的运行不发消息",
		};
	}
	if (row.granted === null) {
		return {
			notSent: "机器人不在会话的勾选里",
			message: `这次运行是会话触发的，飞书机器人「${bot}」不在会话的勾选里：请会话的发起人在会话页勾选它（会话结束之后按结束时的勾选）`,
		};
	}
	return undefined;
}
