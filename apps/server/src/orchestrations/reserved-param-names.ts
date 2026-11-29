// 存量的场景版本里叫 `__proto__` 的入口参数（#503，ADR 0034）：新保存的版本不允许这个名字（`OrchestrationDocument` 里拦），
// 升级之前保存的版本不改，启动时查一次，有就记一行警告（场景和版本号），由人决定改名。
import { RESERVED_PARAM_NAME } from "@sfly/schema";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";

/** 入口参数或子流程入口参数叫 `__proto__` 的版本：场景名和版本号，按场景名、版本号排序。 */
export async function reservedParamVersions(
	db: Db,
): Promise<{ scenario: string; version: number }[]> {
	return db
		.select({ scenario: orchestrations.name, version: orchestrationVersions.number })
		.from(orchestrationVersions)
		.innerJoin(orchestrations, eq(orchestrations.id, orchestrationVersions.orchestrationId))
		.where(
			sql`${orchestrationVersions.document} @? ${`$.nodes[*] ? (@.kind == "entry" || @.kind == "subflow_entry").params[*] ? (@.name == "${RESERVED_PARAM_NAME}")`}::jsonpath`,
		)
		.orderBy(asc(orchestrations.name), asc(orchestrationVersions.number));
}
