import type { ParamDeclView, PresetView, RunView } from "@sfly/schema";
import { own, setOwn, table } from "#/lib/own";
import {
	containsMask,
	defaultFieldValue,
	type FormValues,
	fieldValue,
	initialValues,
	presetFieldValue,
} from "#/run-drawer/trigger-form";

/**
 * 运行抽屉里运行预设的选用（纯逻辑，有单测）：能不能选（{@link usablePreset}）、打开抽屉时默认选哪个
 * （{@link initialPresetId}）、初始表单值与密钥覆盖（{@link initialFormValues}、{@link initialRefOverrides}）、
 * 以及换预设时表单里的字段怎么变（{@link switchPreset}）。
 * 入口参数自己的换算与校验在 run-drawer/trigger-form.ts。
 */

/** 「再次运行」的来源：上一次运行用的参数、预设和项目密钥引用（RunView 里的这几项）。 */
export type RerunSource = Pick<RunView, "params" | "preset" | "secret_refs">;

/** 能用来触发的预设：在预设清单里，并且没有失效（GLOSSARY「失效的运行预设」）。 */
export function usablePreset(
	presets: readonly PresetView[],
	id: string | null,
): PresetView | undefined {
	return presets.find((p) => p.id === id && p.status === "ok");
}

/**
 * 打开抽屉时默认选中哪个预设，选不了（已被删除、已失效或者没有）时是 null（不使用预设）。
 * 直接运行时想选的是浏览器里记住的最近一次用的预设；「再次运行」时是上一次运行用的预设（按 ID 对上，不按名称），
 * 上一次没用预设就是不使用预设，不看记住的预设：记住的是别的运行用的。
 * 「默认选哪个预设」只在这里决定，别处不再各写一遍。
 */
export function initialPresetId(
	presets: readonly PresetView[],
	remembered: string | null,
	rerunOf?: RerunSource,
): string | null {
	const wanted = rerunOf ? (rerunOf.preset?.id ?? null) : remembered;
	return usablePreset(presets, wanted)?.id ?? null;
}

/**
 * 打开运行抽屉时的初始表单值（直接运行或「再次运行」，带或不带初始选中的可用预设）：
 * - 没选预设：同 {@link initialValues}（再次运行时用上次运行的值，secret 和含掩码的除外；直接运行用默认值）；
 * - 选中了可用预设：
 *   - 预设里引用项目密钥的参数：留空（沿用预设密钥，绝不预填原值或掩码）；
 *   - 预设里的普通参数：直接运行时预填预设当前值；「再次运行」且上一次曾临时修改过这个参数
 *     （在 `rerunOf.preset.overridden_params` 里，且上次值不含掩码）时保留上次的临时值，
 *     否则沿用预设当前值（先改了预设再点再次运行拿到预设新值）；
 *   - 非预设参数：同 {@link initialValues}。
 */
export function initialFormValues(
	decls: ParamDeclView[],
	preset: PresetView | undefined,
	rerunOf?: RerunSource,
): FormValues {
	const base = initialValues(decls, rerunOf?.params);
	if (!preset) return base;
	const presetMap = new Map(preset.params.map((q) => [q.name, q]));
	const samePresetRerun = rerunOf?.preset?.id === preset.id;
	const rerunOverridden = new Set(
		samePresetRerun ? (rerunOf?.preset?.overridden_params ?? []) : [],
	);
	return Object.fromEntries(
		decls.map((p) => {
			const q = presetMap.get(p.name);
			if (!q) return [p.name, own(base, p.name) ?? defaultFieldValue(p)];
			if ("secret_ref" in q || q.secret) return [p.name, ""];
			if (
				rerunOverridden.has(p.name) &&
				rerunOf?.params &&
				!p.secret &&
				Object.hasOwn(rerunOf.params, p.name) &&
				!containsMask(rerunOf.params[p.name])
			) {
				return [p.name, fieldValue(p, rerunOf.params[p.name])];
			}
			return [p.name, presetFieldValue(p, q)];
		}),
	);
}

/**
 * 「再次运行」时若上一次把某个预设密钥参数临时改成了引用另一个项目密钥，恢复这个临时密钥名覆盖
 * （密钥名公开可见，不含原值）。其余情况为空表。
 */
export function initialRefOverrides(
	preset: PresetView | undefined,
	rerunOf?: RerunSource,
): Record<string, string> {
	const result = table<string>();
	if (!preset || rerunOf?.preset?.id !== preset.id) return result;
	const overridden = new Set(rerunOf.preset.overridden_params ?? []);
	const refs = rerunOf.secret_refs;
	if (!refs) return result;
	for (const q of preset.params) {
		if (!("secret_ref" in q) || !overridden.has(q.name)) continue;
		const used = own(refs, q.name);
		if (typeof used === "string" && used !== "" && used !== q.secret_ref) {
			setOwn(result, q.name, used);
		}
	}
	return result;
}

/**
 * 换预设（`from` 是原来选中的预设，`to` 是现在选中的预设；不使用预设时为 undefined）时表单里的字段：
 * - 新预设里的参数预填新预设的值（引用密钥的参数留空，绝不带入旧值或掩码）；
 * - 原来在旧预设里、现在不在新预设里的参数回到默认值（不残留旧预设的值）；
 * - 新旧预设里都没有的参数保留用户已经填的值。
 */
export function switchPreset(
	decls: ParamDeclView[],
	values: FormValues,
	from: PresetView | undefined,
	to: PresetView | undefined,
): FormValues {
	const fromNames = new Set(from?.params.map((q) => q.name) ?? []);
	const toMap = new Map(to?.params.map((q) => [q.name, q]) ?? []);
	return Object.fromEntries(
		decls.map((p) => {
			const nextParam = toMap.get(p.name);
			if (nextParam) return [p.name, presetFieldValue(p, nextParam)];
			if (fromNames.has(p.name)) return [p.name, defaultFieldValue(p)];
			return [p.name, own(values, p.name) ?? defaultFieldValue(p)];
		}),
	);
}
