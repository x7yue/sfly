import { and, eq } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * 读一个场景和它的最新版本：**一条语句**，所以场景行上的 `head_version` 和读出的文档一定是同一个版本
 * （两条语句拼起来，中间可能有人保存）。没有最新版本（还没有保存过）时 `head` 为 undefined；场景不存在时整个是 undefined。
 */
export async function readSource(db: Db | Tx, id: string) {
	const [found] = await db
		.select({ scenario: orchestrations, head: orchestrationVersions })
		.from(orchestrations)
		.leftJoin(
			orchestrationVersions,
			and(
				eq(orchestrationVersions.orchestrationId, orchestrations.id),
				eq(orchestrationVersions.number, orchestrations.headVersion),
			),
		)
		.where(eq(orchestrations.id, id));
	return found && { scenario: found.scenario, head: found.head ?? undefined };
}
