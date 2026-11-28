import type { StoredOrchestrationDocument } from "@sfly/schema";
import { and, asc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { orchestrationVersions, runPresets } from "../db/schema.js";
import type { PresetRow } from "../presets/preset-view.js";

/**
 * 预检里按默认值、运行预设的值算的检查要看真正的值：读场景这个版本（预检响应标的那个版本号）的原始文档（secret 参数的默认值是明文，
 * 没有这个版本时 undefined）和运行预设的原始行（按名称排序）。不经过打码的读取函数（路由层拿不到原始文档，biome-plugins/raw-version-document.grit）。
 * 一次预检只读一次：路由读出来交给 `triggerInputs`（预设的值可以很大，不能每项检查各读一遍）。
 */
export interface RawScenario {
	document: StoredOrchestrationDocument;
	/** 预设的原始行：`secretParams` 是值存下时是 secret 的参数名（ADR 0033）。 */
	presets: PresetRow[];
}

export async function rawScenario(
	db: Db | Tx,
	orchestrationId: string,
	versionNumber: number,
): Promise<RawScenario | undefined> {
	const [version] = await db
		.select({ document: orchestrationVersions.document })
		.from(orchestrationVersions)
		.where(
			and(
				eq(orchestrationVersions.orchestrationId, orchestrationId),
				eq(orchestrationVersions.number, versionNumber),
			),
		);
	if (!version) return undefined;
	const presets = await db
		.select()
		.from(runPresets)
		.where(eq(runPresets.orchestrationId, orchestrationId))
		.orderBy(asc(runPresets.name));
	return { document: version.document, presets };
}
