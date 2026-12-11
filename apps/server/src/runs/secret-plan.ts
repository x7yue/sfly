// 这次触发用到的运行预设和它们的值：触发准入、预检、加密副本和引擎都用 {@link triggerInputs} 给出的计划和预设值。
import type { RunPlan } from "../engine/chain.js";
import {
	declaredParams,
	type PresetProblem,
	presetProblems,
	presetRefs,
	type StoredPreset,
} from "../presets/preset-validity.js";
import type { PresetRow } from "../presets/preset-view.js";

/**
 * 这次触发用的一个运行预设（{@link triggerInputs}）。`stored` 是预设里这次用到的部分，
 * 不含 secret 的原值，预设视图从它得出；`values` 是这次实际用的值：`stored` 的普通值加上引用的密钥解出来的值，只给检查和填参数用，
 * 不能进任何响应。
 */
export interface TriggerPreset {
	id: string;
	name: string;
	stored: StoredPreset;
	/** 对照这次的计划，预设失效的原因（{@link presetProblems}，按 `stored` 算）；空表示能用。 */
	problems: PresetProblem[];
	values: Record<string, unknown>;
	/** 按 secret 对待的参数名：这次用到的引用。 */
	secrets: ReadonlySet<string>;
	/** 引用的密钥项目里已经没有了的（解不出值，不在 `values` 里）。 */
	missing: { param: string; secret: string }[];
}

/** 这次触发实际用的东西（{@link triggerInputs}）。 */
export interface TriggerInputs {
	/** 这次运行用的计划。 */
	plan: RunPlan;
	presets: TriggerPreset[];
}

/**
 * 这些预设这次要解密的密钥名。调用方用它从项目密钥取值，交给 {@link triggerInputs}。
 */
export function presetSecretsToResolve(
	presets: readonly Pick<PresetRow, "secretRefs">[],
): string[] {
	return [...new Set(presets.flatMap((preset) => Object.values(presetRefs(preset))))];
}

/**
 * 这次触发实际用的东西：计划、预设这次用到的部分和实际的值。触发准入（一个预设）先算它再判断；预检（场景的全部预设）
 * 调同一个函数，只把结果展示出来：大小检查、短值警告、预设能不能用都只看它，不另外推。`plan` 是版本的原计划；
 * `secretValues` 是 {@link presetSecretsToResolve} 列出的密钥解出来的值（项目里没有的不在里面）。
 */
export function triggerInputs(
	plan: RunPlan,
	presets: readonly Pick<PresetRow, "id" | "name" | "values" | "secretRefs">[],
	secretValues: ReadonlyMap<string, unknown>,
): TriggerInputs {
	const declarations = declaredParams(plan.main.entry.params);
	return {
		plan,
		presets: presets.map((preset) => {
			const stored: StoredPreset = {
				values: preset.values,
				secretRefs: presetRefs(preset),
			};
			const refs = Object.entries(presetRefs(stored));
			const resolved = refs.filter(([, secret]) => secretValues.has(secret));
			return {
				id: preset.id,
				name: preset.name,
				stored,
				problems: presetProblems(stored, declarations),
				values: {
					...stored.values,
					...Object.fromEntries(
						resolved.map(([param, secret]) => [param, secretValues.get(secret)]),
					),
				},
				secrets: new Set(refs.map(([param]) => param)),
				missing: refs
					.filter(([, secret]) => !secretValues.has(secret))
					.map(([param, secret]) => ({ param, secret })),
			};
		}),
	};
}
