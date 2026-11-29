import type { ParamDeclaration, PresetParamView, PresetView } from "@sfly/schema";
import type { runPresets } from "../db/schema.js";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
import { SECRET_MASK } from "../logs/secrets.js";
import {
	describePresetProblem,
	presetProblems,
	presetRefs,
	type StoredPreset,
} from "./preset-validity.js";

export type PresetRow = typeof runPresets.$inferSelect;

/**
 * 预设参数的名单（值和引用的参数），按最新版本入口参数的声明顺序；已不在声明里的排在后面，按名称排序。
 * 预设视图和运行上记的名单（runs.preset_params）都按这个顺序。
 */
export function presetParamNames(
	preset: StoredPreset,
	declarations: readonly ParamDeclaration[],
): string[] {
	const names = new Set([...Object.keys(preset.values), ...Object.keys(presetRefs(preset))]);
	const declared = declarations.map((d) => d.name).filter((name) => names.has(name));
	const undeclared = [...names].filter((name) => !declarations.some((d) => d.name === name)).sort();
	return [...declared, ...undeclared];
}

/**
 * 这个预设里按 secret 对待的参数名：引用了项目密钥的，和最新版本里声明为 secret 的（预设里存的是普通的值时预设失效，见
 * `preset-validity.ts`）。不解析 secret 参数时去掉的（`withheld-secrets.ts`）、触发时锁定的都按它。
 */
export function presetSecretNames(
	preset: Pick<PresetRow, "secretRefs">,
	declarations: readonly ParamDeclaration[],
): Set<string> {
	return new Set([
		...Object.keys(presetRefs(preset)),
		...declarations.filter((d) => d.secret).map((d) => d.name),
	]);
}

/**
 * 用这个预设触发时的计划：主链入口里预设按 secret 对待的参数（引用了项目密钥的）在声明上也标成 secret，
 * 触发时的值集合、说明里的打码、大小检查和它列出的来源都按它算。返回新的对象，原计划不变。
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
 * 运行预设的视图（@sfly/schema 的 PresetView），对照最新版本入口参数的声明。所有接口返回的预设都经过这里：引用给出密钥名；
 * 普通值在参数现在声明为 secret（预设失效，`secret_value`）或已不在声明里（预设失效，`missing`）时打码：已不在声明里的参数之前可能
 * 声明过 secret，值已经遮住过，不能因为删掉声明又露出来。任何接口都不返回 secret 的原值。
 */
export function toPresetView(
	row: PresetRow,
	declarations: readonly ParamDeclaration[],
): PresetView {
	const refs = presetRefs(row);
	const plain = new Set(declarations.filter((d) => !d.secret).map((d) => d.name));
	const problems = presetProblems(row, declarations);
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		params: presetParamNames(row, declarations).map((name): PresetParamView => {
			// 只认自有属性：参数名可以是 `constructor` 这类和继承属性同名的名字。
			const ref = Object.hasOwn(refs, name) ? refs[name] : undefined;
			if (ref !== undefined) return { name, secret: true, secret_ref: ref };
			const masked = !plain.has(name);
			return { name, secret: masked, value: masked ? SECRET_MASK : row.values[name] };
		}),
		status: problems.length === 0 ? "ok" : "invalid",
		problems: problems.map((p) => ({ ...p, message: describePresetProblem(p, declarations) })),
		updated_by: row.updatedBy,
		updated_at: row.updatedAt.toISOString(),
	};
}
