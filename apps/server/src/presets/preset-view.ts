import type { ParamDeclaration, PresetParamView, PresetView } from "@sfly/schema";
import type { runPresets } from "../db/schema.js";
import { SECRET_MASK } from "../logs/secrets.js";
import { describePresetProblem, presetProblems } from "./preset-validity.js";

export type PresetRow = typeof runPresets.$inferSelect;

/**
 * 预设参数的名单，按最新版本入口参数的声明顺序；已不在声明里的排在后面，按名称排序。
 * 预设视图和运行上记的名单（runs.preset_params）都按这个顺序。
 */
export function presetParamNames(
	values: Record<string, unknown>,
	declarations: readonly ParamDeclaration[],
): string[] {
	const declared = declarations.map((d) => d.name).filter((name) => Object.hasOwn(values, name));
	const undeclared = Object.keys(values)
		.filter((name) => !declarations.some((d) => d.name === name))
		.sort();
	return [...declared, ...undeclared];
}

/**
 * 这个预设里按 secret 对待的参数名（ADR 0033）：值存下时是 secret 的（预设上的标记 `secret_params`），或者最新版本里声明为
 * secret 的，任一成立就是。预设的视图、触发时的锁定、`keep`、运行里的打码都用它，不各自再看声明。
 */
export function presetSecretNames(
	row: Pick<PresetRow, "secretParams">,
	declarations: readonly ParamDeclaration[],
): Set<string> {
	return new Set([...row.secretParams, ...declarations.filter((d) => d.secret).map((d) => d.name)]);
}

/**
 * 一个预设参数的视图。所有接口返回的预设都经过这里：secret 的值在这里换成打码后的值，任何接口都不返回原值
 * （ADR 0024「secret 预设参数」，是不是 secret 见 {@link presetSecretNames}）。已经不在声明里的参数（预设失效了）
 * 原来是不是 secret 无从判断，同样打码。
 */
function paramView(
	name: string,
	value: unknown,
	secrets: ReadonlySet<string>,
	declared: boolean,
): PresetParamView {
	const secret = !declared || secrets.has(name);
	return { name, secret, value: secret ? SECRET_MASK : value };
}

/** 运行预设的视图（@sfly/schema 的 PresetView），对照最新版本入口参数的声明。 */
export function toPresetView(
	row: PresetRow,
	declarations: readonly ParamDeclaration[],
): PresetView {
	const declared = new Set(declarations.map((d) => d.name));
	const secrets = presetSecretNames(row, declarations);
	const problems = presetProblems(row.values, declarations);
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		params: presetParamNames(row.values, declarations).map((name) =>
			paramView(name, row.values[name], secrets, declared.has(name)),
		),
		status: problems.length === 0 ? "ok" : "invalid",
		problems: problems.map((p) => ({ ...p, message: describePresetProblem(p, declarations) })),
		updated_by: row.updatedBy,
		updated_at: row.updatedAt.toISOString(),
	};
}
