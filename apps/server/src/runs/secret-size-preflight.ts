import { isDeepStrictEqual } from "node:util";
import { InputsTooLargeError, type ResolveBudget } from "@sfly/orchestration";
import { jsonBytes } from "@sfly/schema";
import type { RunPlan } from "../engine/chain.js";
import { secretSetUncached } from "../logs/secrets.js";
import { type PresetRow, withPresetSecrets } from "../presets/preset-view.js";
import { defaultSecretNames, withRefDefaults } from "./default-secret-refs.js";
import { type KnownMeter, knownParams } from "./known-params.js";
import type { PreflightProblem } from "./preflight.js";
import {
	presetSecretsToResolve,
	type TriggerInputs,
	type TriggerPreset,
	triggerInputs,
} from "./secret-plan.js";
import {
	fixedSecretSizeProblem,
	SECRET_PARAMS_TOO_LARGE,
	secretSizeProblem,
	secretValueList,
} from "./secret-size.js";

const PREFLIGHT_PRESET_SCAN_MAX = 64;

/** 检查预设里直接给的值；不通过时返回 false。 */
function chargePresetValues(budget: ResolveBudget, values: Record<string, unknown>): boolean {
	const size = jsonBytes(values, budget.remaining);
	if (!size.complete) return false;
	try {
		budget.charge(size.bytes);
		return true;
	} catch (error) {
		if (error instanceof InputsTooLargeError) return false;
		throw error;
	}
}

/**
 * 预检里 secret 参数的值合计太大的检查（{@link secretSizeProblem}）。触发时按实际的值检查（{@link createParamsCheck}），
 * 预检接口这时还不知道触发时给什么，只能看已经知道的值，所以：
 *
 * - 触发时**改不了**的值（子流程里由异步任务节点传的常量、子流程入口节点自己的默认值）自己就超限：怎么触发都被拒，
 *   是阻断项（`problems`），说明指出要改场景；
 * - 场景最新版本里 secret 参数的默认值（触发时一个都不给），和每个还能用的运行预设（预设里的值，其余参数用默认值）各算一次，
 *   超过的给警告（`warnings`，带 `origin` 说明是哪一组）：触发时给了更小的值就能触发。
 *   预设算出来的 secret 值列表和只用默认值时完全相同的，不另给（预设固定的普通参数也可以经映射成为子流程的 secret 参数，
 *   所以不能只看预设有没有固定 secret 参数）。
 *
 * 只比总长（{@link SecretSet.oversize}），不建自动机，也不进值集合的缓存（{@link secretSetUncached}）：预检只要有读权限
 * 就能调，控制台每次打开运行抽屉都会调。预设很多、值很大时，每算一个预设让出一次事件循环，不连续占住。
 * 只看这次触发实际用的计划和预设值（{@link triggerInputs}，和触发准入同一个函数）：经整值引用传给子流程 secret 参数的普通值照样算。
 */
export async function secretSizePreflight(
	{
		plan,
		presets,
		meter,
	}: {
		plan: RunPlan;
		presets: readonly TriggerPreset[];
		/** 测试用：算了多少。 */
		meter?: KnownMeter;
	},
	budget: ResolveBudget,
): Promise<{
	problems: PreflightProblem[];
	warnings: PreflightProblem[];
}> {
	const none = { problems: [], warnings: [] };
	const declared = [...plan.chains.values()].some((c) => c.entry.params.some((d) => d.secret));
	if (!declared && presets.every((p) => p.secrets.size === 0)) return none;

	const fixed = fixedSecretSizeProblem(plan, budget, meter);
	if (fixed) return { problems: [fixed], warnings: [] };

	const declarations = plan.main.entry.params;
	const defaults = Object.fromEntries(declarations.map((d) => [d.name, d.default ?? null]));
	const defaultChains = knownParams(plan, defaults, budget, meter);
	const defaultValues = secretValueList(defaultChains);
	// 算出来的 secret 值和只用默认值时完全相同的预设：用它们触发用的也是这些默认值，默认值的警告对它们同样适用。
	const sameAsDefaults: string[] = [];
	const fromPresets: PreflightProblem[] = [];
	for (const preset of presets.slice(0, PREFLIGHT_PRESET_SCAN_MAX)) {
		// 失效的预设、引用的密钥没有了的预设不能用来触发。
		if (preset.problems.length > 0 || preset.missing.length > 0) continue;
		// 预设里引用了项目密钥的参数在这里同样是 secret：密钥的值算进合计，也列进来源。
		if (!chargePresetValues(budget, preset.values)) break;
		const marked = withPresetSecrets(plan, preset.secrets);
		const chains = knownParams(marked, { ...defaults, ...preset.values }, budget, meter);
		const values = secretValueList(chains);
		if (isDeepStrictEqual(values, defaultValues)) {
			sameAsDefaults.push(preset.id);
			continue;
		}
		const problem = secretSizeProblem(
			chains,
			{ kind: "preset", id: preset.id, name: preset.name },
			secretSetUncached(values),
		);
		if (problem) fromPresets.push(problem);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	const fromDefaults = secretSizeProblem(
		defaultChains,
		{ kind: "defaults", presetIds: sameAsDefaults },
		secretSetUncached(defaultValues),
	);
	const warnings = [...(fromDefaults ? [fromDefaults] : []), ...fromPresets];
	return { problems: [], warnings };
}

/**
 * 这次触发里大小检查要用到的项目密钥名（和触发准入同一个来源）：运行预设引用的，和 secret 参数默认值引用的。
 * 调用方用它们从项目密钥取值，交给 {@link secretSizeOfTrigger}。
 */
export function secretSizeSecretNames(
	plan: RunPlan,
	presets: readonly Pick<PresetRow, "secretRefs">[],
): string[] {
	return [...new Set([...presetSecretsToResolve(presets), ...defaultSecretNames(plan)])];
}

/** 一次大小检查（{@link secretSizeOfTrigger}）的结果。 */
export interface SecretSizeCheck {
	/** 这次触发实际用的东西（预检的短值警告、预设视图的 `stored` 也从它来）。 */
	inputs: TriggerInputs;
	/** 触发时改不了的值超限：阻断项。 */
	problems: PreflightProblem[];
	/** 默认值和每个还能用的预设各算一次的警告（带 `origin`）。 */
	warnings: PreflightProblem[];
	/**
	 * 每个预设要显示的警告（#702）：它自己的那一条（`origin.kind === "preset"`），加上默认值那一条
	 * （`origin.kind === "defaults"`）里 `preset_ids` 列出的预设——它们的 secret 值和默认值完全相同，用它们触发用的也是默认值。
	 * 列表多、超过扫描上限的预设没有条目（预检也不给它们警告）。
	 */
	byPreset: Map<string, PreflightProblem[]>;
}

/**
 * 按这次触发实际用的值做一次大小检查（{@link secretSizePreflight}）：计划和预设值由触发准入用的同一个函数算出
 * （{@link triggerInputs}、{@link withRefDefaults}），判断和触发时、运行里都是同一个。`secretValues` 是
 * {@link secretSizeSecretNames} 列出的密钥解出来的值。
 *
 * 结果给预检接口整体用，也按预设分开给预设视图：保存、修改预设时就给出「用它触发会被拒绝」的提示（#702），不阻断保存。
 */
export async function secretSizeOfTrigger(
	{
		plan,
		rows,
		secretValues,
		meter,
	}: {
		plan: RunPlan;
		/** 场景的运行预设的原始行。 */
		rows: readonly Pick<PresetRow, "id" | "name" | "values" | "secretRefs">[];
		/** {@link secretSizeSecretNames} 列出的密钥解出来的值（项目里没有的不在里面）。 */
		secretValues: ReadonlyMap<string, unknown>;
		/** 测试用：算了多少。 */
		meter?: KnownMeter;
	},
	budget: ResolveBudget,
): Promise<SecretSizeCheck> {
	const triggered = triggerInputs(plan, rows, secretValues);
	// 默认值引用项目密钥的参数补上密钥的值（只在检查里用）：和预检、触发准入检查的是同一份值。
	const inputs: TriggerInputs = {
		plan: withRefDefaults(triggered.plan, secretValues),
		presets: triggered.presets,
	};
	const { problems, warnings } = await secretSizePreflight(
		{ plan: inputs.plan, presets: inputs.presets, meter },
		budget,
	);
	const byPreset = new Map<string, PreflightProblem[]>();
	const note = (id: string, problem: PreflightProblem) => {
		const known = byPreset.get(id);
		if (known) known.push(problem);
		else byPreset.set(id, [problem]);
	};
	for (const warning of warnings) {
		if (warning.code !== SECRET_PARAMS_TOO_LARGE) continue;
		if (warning.origin?.kind === "preset") note(warning.origin.preset_id, warning);
		else if (warning.origin?.kind === "defaults") {
			for (const id of warning.origin.preset_ids) note(id, warning);
		}
	}
	return { inputs, problems, warnings, byPreset };
}
