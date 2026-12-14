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
	const declaredNames = new Set(declarations.map((d) => d.name));
	const declared = declarations.map((d) => d.name).filter((name) => names.has(name));
	const undeclared = [...names].filter((name) => !declaredNames.has(name)).sort();
	return [...declared, ...undeclared];
}

/**
 * 用这个预设触发时的计划：主链入口里预设按 secret 对待的参数（引用了项目密钥的）在声明上也标成 secret，
 * 触发时的值集合、说明里的打码、大小检查和它列出的来源都按它算。返回新的对象，原计划不变。
 */
export function withPresetSecrets(plan: RunPlan, secrets: ReadonlySet<string>): RunPlan {
	const plain = new Set(plan.main.entry.params.filter((d) => !d.secret).map((d) => d.name));
	if (![...secrets].some((name) => plain.has(name))) return plan;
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
 *
 * `warnings` 是保存时就能看见的提示（#702，`secret_params_too_large`：用它触发会被拒绝），由调用方按场景最新版本算好
 * （`runs/secret-size-preflight.ts` 的 `secretSizeOfTrigger`，和预检、触发时同一个判断），不阻断保存。
 */
export function toPresetView(
	row: PresetRow,
	declarations: readonly ParamDeclaration[],
	warnings: readonly { code: string; message: string }[] = [],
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
		warnings: warnings.map((w) => ({ code: w.code, message: w.message })),
		updated_by: row.updatedBy,
		updated_at: row.updatedAt.toISOString(),
	};
}
