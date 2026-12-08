import { clipText, NAME_MAX_CHARS, WARNING_GENERATION_LIMIT } from "@sfly/orchestration";
import {
	type DocumentWarningView,
	PRESET_INVALIDATED_WARNING,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { asc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { runPresets } from "../db/schema.js";
import {
	declaredParams,
	describePresetProblems,
	entryParams,
	presetProblems,
} from "./preset-validity.js";

/**
 * 保存（或恢复）出场景的新版本以后，原来可用、对照新版本会失效的运行预设各给出一条警告
 * （docs/SEMANTICS.md §6「运行预设」）：`preset_invalidated`，消息写明预设名和原因。只警告，不阻止保存。
 * 「原来可用」是对照新版本的上一个版本（`before`）；原来就已失效的预设不重复警告，第一个版本之前（没有 `before`）没有预设可言。
 * 检查（不保存）时 `after` 是保存之后会存成的文档、`before` 是最新版本。
 * 判断用的是 {@link presetProblems}，和预设视图、触发时的检查是同一个函数。
 */
export async function presetInvalidatedWarnings(
	db: Db | Tx,
	orchestrationId: string,
	before: StoredOrchestrationDocument | undefined,
	after: StoredOrchestrationDocument,
): Promise<DocumentWarningView[]> {
	if (!before) return [];
	const presets = await db
		.select()
		.from(runPresets)
		.where(eq(runPresets.orchestrationId, orchestrationId))
		.orderBy(asc(runPresets.name));
	if (presets.length === 0) return [];
	// 声明按名字整理成表。
	const [wasDeclared, nowDeclared] = [
		declaredParams(entryParams(before)),
		declaredParams(entryParams(after)),
	];
	const warnings: DocumentWarningView[] = [];
	for (const preset of presets) {
		if (presetProblems(preset, wasDeclared).length > 0) continue;
		const problems = presetProblems(preset, nowDeclared);
		if (problems.length === 0) continue;
		warnings.push({
			code: PRESET_INVALIDATED_WARNING,
			message: `运行预设「${clipText(preset.name, NAME_MAX_CHARS)}」已失效：${describePresetProblems(problems, nowDeclared)}`,
			target: preset.name,
		});
		// 这种警告最多逐条列 {@link MAX_SAME_WARNINGS} 条，再多的合并（`limitWarnings`）。
		if (warnings.length > WARNING_GENERATION_LIMIT) break;
	}
	return warnings;
}
