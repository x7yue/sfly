import type { ParamDeclView, PresetProblemView, PresetView, PresetWarningView } from "@sfly/schema";
import { PRESET_INVALID_LABEL } from "#/lib/copy";
import { member } from "#/lib/member-fields";
import { copyTable, setOwn, tableFrom } from "#/lib/own";
import { fixed, joinParts, type TextPart, untrusted } from "#/lib/untrusted-text";
import { draftFromPreset, type PresetDraft, presetParamParts } from "./preset-form";
import { usablePreset } from "./preset-selection";

/**
 * 失效的运行预设（GLOSSARY「失效的运行预设」）在控制台里怎么写、怎么修的纯逻辑（有单测）：
 * 失效的原因写成一句话（运行抽屉的选择框、管理对话框的列表），以及编辑表单里还没修好的地方。
 * 预设是不是失效、为什么，只看控制面算出来的 `status` 和 `problems`，这里不重新判断。
 */

/** 「不符合现在的类型（number）」：重新填写的提示里用；参数的声明找不到时不写类型。 */
const mismatchParts = (param: string, decls: ParamDeclView[]): TextPart[] => {
	const type = decls.find((p) => p.name === param)?.type;
	return [fixed`不符合现在的类型`, ...(type ? [fixed`（`, untrusted(type), fixed`）`] : [])];
};

/**
 * 失效的原因：控制面给每个问题写好了一句话（`message`，里面可能拼着参数名），这里只用「；」连起来，不自己拼。
 * 每句是别人写的一段（{@link problemsParts}）；只能放纯文字的地方（下拉的选项）用这个字符串。
 */
export const problemsText = (problems: PresetProblemView[]) =>
	problems.map((p) => p.message).join("；");

/** 失效的原因，每句各自是一段，用固定的「；」连起来。 */
export const problemsParts = (problems: PresetProblemView[]): TextPart[] =>
	joinParts(
		problems.map((p) => [untrusted(p.message)]),
		fixed`；`,
	);

/**
 * 不阻止保存和使用的提示（`warnings`，#702）：控制面为每条写好了一段说明（现在只有 secret 参数的值合计太大，
 * 说明分行写明原因、占得最多的参数和怎么办），这里每句各自是一段，用固定的「；」连起来，不自己拼。
 */
export const warningsParts = (warnings: readonly PresetWarningView[]): TextPart[] =>
	joinParts(
		// 每段是多行正文（原因、占得最多的参数、怎么办）：`text` 让换行照常排版，不写成 `⟨U+000A⟩`。
		warnings.map((w) => [untrusted(w.message, "text")]),
		fixed`；`,
	);

/**
 * 「再次运行」时原来的预设用不了的提示：已被删除，或者已失效（写明原因）；预设可用、原来没用预设时是 null。
 * 能不能用和 {@link usablePreset} 一致；预设还在时写它现在的名称（选择框和管理对话框里都是这个名称），
 * 已被删除时只剩运行记下的名称。
 */
export function unusablePresetNotice(
	presets: readonly PresetView[],
	ran: { id: string; name: string } | null,
): TextPart[] | null {
	if (!ran || usablePreset(presets, ran.id)) return null;
	const preset = presets.find((p) => p.id === ran.id);
	// 预设的名称是成员写的，失效的原因是控制面写的（里面有参数名）：各自是一段。
	return preset
		? [
				fixed`预设 `,
				member("preset.name", preset.name),
				fixed` `,
				untrusted(PRESET_INVALID_LABEL),
				fixed`：`,
				untrusted(problemsText(preset.problems)),
			]
		: [fixed`预设 `, member("preset.name", ran.name), fixed` 已删除`];
}

/** 编辑预设时还没修好的地方；新建、或者预设可用时是空的。 */
export interface Repair {
	/** 已不存在的预设参数（参数被删除或改名）：名称和保存的内容（值，或「密钥 名字」，分段），按预设里的顺序。 */
	gone: Array<{ name: string; text: TextPart[] }>;
	/** `gone` 里还勾选着的名称：保存之前要取消勾选。 */
	kept: string[];
	/**
	 * 要求重新填写的预设参数 → 提示；重新填写以后去掉。两种：保存的值不符合现在的类型；
	 * 参数现在是 secret、预设里存的却是普通值（`secret_value`，要改成填项目密钥的名字）。
	 */
	refill: Record<string, TextPart[]>;
}

export const noRepair: Repair = { gone: [], kept: [], refill: {} };

const reasonOf = (preset: PresetView, reason: PresetProblemView["reason"]) =>
	new Set(preset.problems.filter((p) => p.reason === reason).map((p) => p.param));

export function repairOf(preset: PresetView, decls: ParamDeclView[]): Repair {
	const missing = reasonOf(preset, "missing");
	const mismatched = reasonOf(preset, "type_mismatch");
	const gone = preset.params.filter((p) => missing.has(p.name));
	const mismatchRefill = preset.params
		.filter((p) => mismatched.has(p.name) && "value" in p)
		.map((p): [string, TextPart[]] => [
			p.name,
			[
				fixed`保存的值 `,
				...presetParamParts(p),
				fixed` `,
				...mismatchParts(p.name, decls),
				fixed`，请重新填写`,
			],
		]);
	const secretRefill = preset.problems
		.filter((q) => q.reason === "secret_value")
		.map((q): [string, TextPart[]] => [q.param, [untrusted(q.message)]]);
	return {
		gone: gone.map((p) => ({ name: p.name, text: presetParamParts(p) })),
		kept: gone.map((p) => p.name),
		refill: tableFrom([...mismatchRefill, ...secretRefill]),
	};
}

/**
 * 编辑预设时表单的初始内容：和 {@link draftFromPreset} 一样，已不存在的参数不进表单；
 * 保存的值不符合现在类型的参数不带进表单，输入框留空要求重新填写（开关没有「空」，显示关）；
 * 参数现在是 secret 的，这一行已经是填密钥名（{@link draftFromPreset}），提示写明原因。
 */
export function repairDraft(preset: PresetView, decls: ParamDeclView[]): PresetDraft {
	const draft = draftFromPreset(preset, decls);
	const mismatched = reasonOf(preset, "type_mismatch");
	for (const p of decls) {
		if (mismatched.has(p.name) && p.type !== "boolean" && Object.hasOwn(draft.values, p.name))
			setOwn(draft.values, p.name, "");
	}
	return draft;
}

/** 勾选或取消勾选一个已不存在的参数。 */
export function keepGone(repair: Repair, name: string, keep: boolean): Repair {
	const others = repair.kept.filter((n) => n !== name);
	return { ...repair, kept: keep ? [...others, name] : others };
}

/** 一个预设参数重新填写了（或取消、重新勾选了），不再要求重新填写。 */
export function refilled(repair: Repair, name: string): Repair {
	return { ...repair, refill: copyTable(repair.refill, name) };
}

/** 现在还没修好的地方：没取消勾选的已不存在的参数，以及仍然勾选着、还没重新填写的参数（参数名 → 提示）。 */
export function repairErrors(
	repair: Repair,
	draft: PresetDraft,
): { gone?: TextPart[]; values: Record<string, TextPart[]> } {
	return {
		...(repair.kept.length > 0 && {
			gone: [
				...joinParts(
					repair.kept.map((name) => [member("param.name", name)]),
					fixed`、`,
				),
				fixed` 已不在入口参数里，取消勾选之后才能保存`,
			],
		}),
		values: tableFrom(
			Object.entries(repair.refill).filter(
				([name]) => Object.hasOwn(draft.values, name) || Object.hasOwn(draft.refs, name),
			),
		),
	};
}

export const hasRepairErrors = (errors: ReturnType<typeof repairErrors>) =>
	errors.gone !== undefined || Object.keys(errors.values).length > 0;
