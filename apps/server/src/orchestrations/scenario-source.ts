import { and, eq } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 读一个场景和它的最新版本。没有最新版本时 `head` 为 undefined；场景不存在时整个是 undefined。 */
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
