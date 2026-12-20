import { eq } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { agentCredentials } from "../db/schema.js";

/**
 * 控制面启动时删掉旧的共享令牌记录（`kind = 'shared'`，#848）：`SFLY_AGENT_TOKEN` 不再支持，启动时设了它就会报错，
 * 库里之前登记的共享令牌也不能继续有效（ADR 0029「迁移与过渡」的过渡窗口已经关上）。
 * 只删 `kind = 'shared'` 的记录，按台签发的 Agent 凭据不受影响；可以重复执行，每次启动都执行一遍。返回删掉了几条。
 */
export async function removeSharedAgentTokens(db: Db): Promise<number> {
	const removed = await db
		.delete(agentCredentials)
		.where(eq(agentCredentials.kind, "shared"))
		.returning({ id: agentCredentials.id });
	return removed.length;
}
