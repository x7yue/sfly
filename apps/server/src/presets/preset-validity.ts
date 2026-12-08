import { clipText, DECLARED_LISTED_MAX, NAME_MAX_CHARS } from "@sfly/orchestration";
import type { ParamDeclaration, StoredOrchestrationDocument } from "@sfly/schema";
import type { runPresets } from "../db/schema.js";
import { matchesParamType } from "../engine/params.js";

type PresetRow = typeof runPresets.$inferSelect;

/**
 * 预设引用的项目密钥：参数名 → 密钥名（#503，ADR 0034）。升级之前的行是 null，启动时搬完（`secrets/preset-secret-move.ts`）才开始服务，
 * 所以这里读到 null 是程序错误，不当成没有引用。
 */
export function presetRefs(row: Pick<PresetRow, "secretRefs">): Record<string, string> {
	if (row.secretRefs === null) {
		throw new Error("运行预设还没有把 secret 值搬成项目密钥：启动时的搬迁应该已经做完");
	}
	return row.secretRefs;
}

/** 预设存下的：普通的值和对项目密钥的引用。 */
export type StoredPreset = Pick<PresetRow, "values" | "secretRefs">;

/**
 * 预设参数和最新版本对不上的一处（GLOSSARY「失效的运行预设」）：`missing` 是参数已不存在（被删除或改名），
 * `type_mismatch` 是保存的值不符合它现在的类型，`secret_value` 是参数现在声明为 secret、预设里存的却是普通的值（ADR 0034：
 * 按 secret 对待的参数只能引用项目密钥）。
 */
export interface PresetProblem {
	param: string;
	reason: "missing" | "type_mismatch" | "secret_value";
}

/** 入口节点的参数声明，按参数名整理。 */
export type DeclaredParams = ReadonlyMap<string, ParamDeclaration>;

/** 参数声明按名字整理成表。 */
export const declaredParams = (declarations: readonly ParamDeclaration[]): DeclaredParams =>
	new Map(declarations.map((d) => [d.name, d]));

const declaredOf = (declarations: readonly ParamDeclaration[] | DeclaredParams): DeclaredParams =>
	declarations instanceof Map ? declarations : declaredParams(declarations as ParamDeclaration[]);

/** 场景版本入口节点的参数声明；没有入口节点时为空。 */
export function entryParams(document: StoredOrchestrationDocument): ParamDeclaration[] {
	const entry = document.nodes.find((n) => n.kind === "entry");
	return entry?.kind === "entry" ? entry.params : [];
}

/**
 * 运行预设对照最新版本入口节点的参数声明是否可用（ADR 0024「按参数名称取值，只对照最新版本」）：
 * 按参数名称排序列出对不上的地方，空表示可用。类型检查与触发时补参数相同（不做类型转换，`json` 接受任何值）。
 * 引用了项目密钥的参数只看还在不在声明里：密钥的值预设里看不出来，类型触发时检查。
 * 最新版本新增的参数不算问题，默认值、是否必填也不参与判断；参数现在声明为 secret、预设里存的是普通的值时失效（ADR 0034）。
 * 预设的视图（预设清单、预检）、触发、保存版本时的警告都用它，不各写一套。
 */
export function presetProblems(
	preset: StoredPreset,
	declarations: readonly ParamDeclaration[] | DeclaredParams,
): PresetProblem[] {
	const declared = declaredOf(declarations);
	const problems: PresetProblem[] = [];
	for (const [param, value] of Object.entries(preset.values)) {
		const decl = declared.get(param);
		if (!decl) problems.push({ param, reason: "missing" });
		else if (decl.secret) problems.push({ param, reason: "secret_value" });
		else if (!matchesParamType(decl.type, value)) problems.push({ param, reason: "type_mismatch" });
	}
	for (const param of Object.keys(presetRefs(preset))) {
		if (!declared.has(param)) problems.push({ param, reason: "missing" });
	}
	return problems.sort((a, b) => (a.param < b.param ? -1 : 1));
}

/** 一个问题写成一句话：哪个参数、什么问题；类型不对时写明它现在的类型。预设视图里每个问题的 `message` 就是它。 */
export function describePresetProblem(
	{ param, reason }: PresetProblem,
	declarations: readonly ParamDeclaration[] | DeclaredParams,
): string {
	// 参数名没有长度上限，句子里只留前面一段（警告里嵌的名字都这样）。
	const name = clipText(param, NAME_MAX_CHARS);
	if (reason === "missing") return `参数 ${name} 已不存在`;
	if (reason === "secret_value") {
		return `参数 ${name} 现在是 secret 参数，预设里存的是普通的值：要改成引用项目密钥`;
	}
	const type = declaredOf(declarations).get(param)?.type;
	return `参数 ${name} 保存的值不符合现在的类型${type ? `（${type}）` : ""}`;
}

/**
 * 失效的原因写成一句话（409 `preset_invalid` 和保存版本时的警告用）：各个问题的说明用「；」连起来，
 * 问题很多时只写前 {@link DECLARED_LISTED_MAX} 个，后面写一共几处。
 */
export function describePresetProblems(
	problems: readonly PresetProblem[],
	declarations: readonly ParamDeclaration[] | DeclaredParams,
): string {
	const declared = declaredOf(declarations);
	const listed = problems
		.slice(0, DECLARED_LISTED_MAX)
		.map((p) => describePresetProblem(p, declared))
		.join("；");
	return problems.length > DECLARED_LISTED_MAX ? `${listed}；等共 ${problems.length} 处` : listed;
}
