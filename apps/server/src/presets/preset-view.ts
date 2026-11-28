import type { ParamDeclaration, PresetParamView, PresetView } from "@sfly/schema";
import type { runPresets } from "../db/schema.js";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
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
 * 用这个预设触发时的计划：主链入口里预设按 secret 对待的参数（{@link presetSecretNames}）在声明上也标成 secret，
 * 触发时的值集合、说明里的打码、大小检查和它列出的来源都按它算，不各自再配预设的标记。返回新的对象，原计划不变。
 */
export function withPresetSecrets(plan: RunPlan, secrets: ReadonlySet<string>): RunPlan {
	if (
		![...secrets].some((name) => plan.main.entry.params.some((d) => d.name === name && !d.secret))
	)
		return plan;
	const main: ChainPlan = {
		...plan.main,
		entry: {
			...plan.main.entry,
			params: plan.main.entry.params.map((d) =>
				secrets.has(d.name) && !d.secret ? { ...d, secret: true } : d,
			),
		} as ChainPlan["entry"],
	};
	return {
		main,
		chains: new Map(
			[...plan.chains].map(([id, chain]) => [id, chain === plan.main ? main : chain]),
		),
		dispatch: plan.dispatch,
	};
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
	keepable: boolean,
): PresetParamView {
	const secret = !declared || secrets.has(name);
	return { name, secret, keepable, value: secret ? SECRET_MASK : value };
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
			paramView(
				name,
				row.values[name],
				secrets,
				declared.has(name),
				keepProblem(name, declarations, row) === undefined,
			),
		),
		status: problems.length === 0 ? "ok" : "invalid",
		problems: problems.map((p) => ({ ...p, message: describePresetProblem(p, declarations) })),
		updated_by: row.updatedBy,
		updated_at: row.updatedAt.toISOString(),
	};
}

export const NOTHING_SAVED: Pick<PresetRow, "values" | "secretParams"> = {
	values: {},
	secretParams: [],
};

/**
 * 能不能沿用（`keep`）这个预设里这个参数存下的值：不能时返回原因（修改时就报这一句），能时 undefined。参数还在声明里、按 secret 对待
 * （{@link presetSecretNames}）、预设里有值、值不是空的、符合现在的类型，才能沿用。预设视图的 `keepable` 和修改时的检查都用它，
 * 不各写一套。
 */
export function keepProblem(
	name: string,
	declarations: readonly ParamDeclaration[],
	saved: Pick<PresetRow, "values" | "secretParams">,
): string | undefined {
	const decl = declarations.find((d) => d.name === name);
	if (!decl) return `参数 ${name} 没有声明`;
	if (!presetSecretNames(saved, declarations).has(name)) {
		return `参数 ${name} 不是 secret 参数，不能沿用原值，要给一个值`;
	}
	if (!Object.hasOwn(saved.values, name)) {
		return `参数 ${name} 在这个预设里还没有值，不能沿用原值，要给一个值`;
	}
	const value = saved.values[name];
	if (value === undefined || value === null) return `参数 ${name} 要填一个值`;
	if (presetProblems({ [name]: value }, declarations)[0]?.reason === "type_mismatch") {
		return `参数 ${name} 原来的值不是 ${decl.type} 类型，要重新输入`;
	}
	if (typeof value === "string" && value.trim() === "") {
		return `参数 ${name} 原来的值是空的，要重新输入`;
	}
	return undefined;
}
