import {
	type ParamDeclView,
	PresetDescription,
	PresetName,
	type PresetParamInput,
	type PresetView,
	SecretName,
} from "@sfly/schema";
import { member } from "#/lib/member-fields";
import { copyTable, own, setOwn, table, withOwn } from "#/lib/own";
import {
	fixed,
	jsonParts,
	type TextPart,
	untrusted,
	untrustedPartsPlain,
	valueParts,
} from "#/lib/untrusted-text";
import {
	defaultFieldValue,
	type FieldValue,
	type FormValues,
	fieldSchema,
	fieldValue,
	toParamValue,
} from "#/run-drawer/trigger-form";

/**
 * 运行预设编辑表单的纯逻辑（有单测）：勾选哪些参数作为预设参数、它们的值、校验与请求体。
 * 参数值的换算与校验沿用运行抽屉的入口参数表单（run-drawer/trigger-form.ts）。
 */

export interface PresetDraft {
	name: string;
	description: string;
	/** 勾选为预设参数、固定一个普通值的参数 → 表单里的值；没勾选的、引用项目密钥的参数不在里面。 */
	values: Record<string, FieldValue>;
	/**
	 * 勾选为预设参数、引用项目密钥的参数 → 填的密钥名（还没填是空串）。和 `values` 互斥：一个勾选的参数在其中一个里。
	 * 声明为 secret 的参数只能引用密钥，勾选后总在这里。
	 */
	refs: Record<string, string>;
}

/** 草稿的值和引用按参数名存：没有原型的表，读写都按自有键（`lib/own`）。 */
export const emptyDraft = (): PresetDraft => ({
	name: "",
	description: "",
	values: table(),
	refs: table(),
});

/** 这个参数勾选为预设参数了（固定值或引用密钥）。 */
export const isChecked = (draft: PresetDraft, p: ParamDeclView): boolean =>
	Object.hasOwn(draft.values, p.name) || Object.hasOwn(draft.refs, p.name);

/** 这个参数在预设里引用项目密钥（而不是固定一个值）。 */
export const isRef = (draft: PresetDraft, p: ParamDeclView): boolean =>
	Object.hasOwn(draft.refs, p.name);

/**
 * 预设里一个预设参数的只读显示：引用写成「密钥 名字」，值照常显示（secret 的值是 `******`）。密钥名、值是成员写的，
 * 各自是一段（#714）；只能放纯文字的地方（只读的输入框）用 `untrustedPartsPlain`。
 */
export const presetParamParts = (p: PresetView["params"][number]): TextPart[] =>
	"secret_ref" in p ? [fixed`密钥 `, member("secret.name", p.secret_ref)] : valueParts(p.value);

/**
 * 运行抽屉里预设锁定的参数（只看不改）的声明：预设视图里标成 secret 的参数（引用，或参数现在是 secret 而存的是普通值，ADR 0033）
 * 按 secret 参数显示。引用的显示见 {@link presetParamParts}；要输入新值的地方按入口参数现在的声明。
 */
export function declsForPreset(decls: ParamDeclView[], preset: PresetView): ParamDeclView[] {
	const secret = new Set(preset.params.filter((q) => q.secret).map((q) => q.name));
	return decls.map((d) => (!d.secret && secret.has(d.name) ? { ...d, secret: true } : d));
}

/**
 * 编辑已有的预设：表单带着它现在的名称、说明和预设参数，没固定的参数不勾选。引用的参数带着密钥名；
 * 参数现在是 secret、预设里存的却是普通值（`secret_value`）的，值不带进表单，这一行改成填密钥名。
 */
export function draftFromPreset(preset: PresetView, decls: ParamDeclView[]): PresetDraft {
	const draft = emptyDraft();
	draft.name = preset.name;
	draft.description = preset.description;
	for (const p of decls) {
		const fixed = preset.params.find((q) => q.name === p.name);
		if (!fixed) continue;
		if ("secret_ref" in fixed) setOwn(draft.refs, p.name, fixed.secret_ref);
		else if (fixed.secret || p.secret) setOwn(draft.refs, p.name, "");
		else setOwn(draft.values, p.name, fieldValue(p, fixed.value));
	}
	return draft;
}

/**
 * 把运行抽屉里（不使用预设时）填的值存为预设：填了值的参数默认勾上、值带过来，还是默认值、没动过的也算；
 * 布尔参数的开关总有一个值（开或关），也勾上。留空的参数不勾。secret 参数填了值也勾上，但预设里不存 secret 的值：
 * 这一行改成填项目密钥的名字（留空，不填保存不了）。名称和说明由用户来写。
 */
export function draftFromFormValues(decls: ParamDeclView[], values: FormValues): PresetDraft {
	const filled = decls.filter((p) => toParamValue(p, own(values, p.name)) !== undefined);
	const draft = emptyDraft();
	for (const p of filled) {
		if (p.secret) setOwn(draft.refs, p.name, "");
		else setOwn(draft.values, p.name, own(values, p.name) ?? fieldValue(p, undefined));
	}
	return draft;
}

/**
 * 要重新输入、还没有值的字段在草稿里的值，和控件按 `p`（入口参数现在的声明）显示的一致，保存时校验的也是这个值：
 * 普通布尔参数是开关，显示「关」，草稿就是 false；secret 的布尔参数是「请选择」的下拉，草稿是空串（没选）；其余是空的输入框。
 */
export const blankFieldValue = (p: ParamDeclView): FieldValue =>
	p.type === "boolean" && !p.secret ? false : "";

/**
 * 勾选或取消一个参数：勾选时普通参数先填上它的默认值；声明为 secret 的参数只能引用项目密钥，勾选后等着填密钥名。
 */
export function toggleParam(draft: PresetDraft, p: ParamDeclView, checked: boolean): PresetDraft {
	const values = copyTable(draft.values, p.name);
	const refs = copyTable(draft.refs, p.name);
	if (!checked) return { ...draft, values, refs };
	return p.secret
		? { ...draft, values, refs: withOwn(refs, p.name, "") }
		: { ...draft, values: withOwn(values, p.name, defaultFieldValue(p)), refs };
}

/**
 * 打开或关掉一个已勾选的普通参数的「引用项目密钥」：打开后这一行改填密钥名；关掉回到固定一个值，值是参数的默认值。
 * 声明为 secret 的参数没有这个开关（总是引用）。
 */
export function setRefMode(draft: PresetDraft, p: ParamDeclView, on: boolean): PresetDraft {
	const values = copyTable(draft.values, p.name);
	const refs = copyTable(draft.refs, p.name);
	return on
		? { ...draft, values, refs: withOwn(refs, p.name, "") }
		: { ...draft, values: withOwn(values, p.name, defaultFieldValue(p)), refs };
}

/** 校验错误：名称、说明、一个参数都没勾选，以及勾选的参数各自的错误（参数名 → 错误信息）。 */
export interface DraftErrors {
	name?: string;
	description?: string;
	params?: string;
	values: Record<string, string>;
}

export const hasErrors = (errors: DraftErrors) =>
	errors.name !== undefined ||
	errors.description !== undefined ||
	errors.params !== undefined ||
	Object.keys(errors.values).length > 0;

/** 校验表单内容：勾选的参数必须填值（字符串不能为空），数字与 JSON 要格式正确；引用项目密钥的参数要填合格的密钥名。 */
export function draftErrors(draft: PresetDraft, decls: ParamDeclView[]): DraftErrors {
	const errors: DraftErrors = { values: table() };
	const name = PresetName.safeParse(draft.name);
	if (!name.success) errors.name = name.error.issues[0]?.message;
	const description = PresetDescription.safeParse(draft.description);
	if (!description.success) errors.description = description.error.issues[0]?.message;
	const checked = decls.filter((p) => isChecked(draft, p));
	if (checked.length === 0) errors.params = "至少勾选一个参数";
	for (const p of checked) {
		const message = isRef(draft, p)
			? refError(own(draft.refs, p.name) ?? "")
			: fieldSchema(p, true).safeParse(own(draft.values, p.name)).error?.issues[0]?.message;
		if (message) setOwn(errors.values, p.name, message);
	}
	return errors;
}

/** 密钥名填得对不对（有没有这个密钥由控制面保存时检查）；对的是 undefined。 */
function refError(ref: string): string | undefined {
	if (ref.trim() === "") return "请填项目密钥的名字";
	return SecretName.safeParse(ref.trim()).error?.issues[0]?.message;
}

/** 已通过校验的表单内容 → 新建或修改预设的请求体（预设参数的完整清单）；预设参数按声明顺序。 */
export function toPresetBody(
	draft: PresetDraft,
	decls: ParamDeclView[],
): { name: string; description: string; params: PresetParamInput[] } {
	return {
		name: draft.name.trim(),
		description: draft.description.trim(),
		params: decls
			.filter((p) => isChecked(draft, p))
			.map((p) =>
				isRef(draft, p)
					? { name: p.name, secret_ref: (own(draft.refs, p.name) ?? "").trim() }
					: { name: p.name, value: toParamValue(p, own(draft.values, p.name)) },
			),
	};
}

/**
 * 控制面拒绝保存（400 `invalid_preset`）时，把指到某个预设参数的问题（`path` 是 `body.params.<序号>.…`，序号是请求体里预设参数的序号）
 * 对回参数名 → 原因；例如引用的密钥在项目里不存在，写在引用那一行。没有指到具体参数的问题不在里面。
 */
export function paramIssues(
	details: unknown,
	params: readonly PresetParamInput[],
): Record<string, TextPart[]> {
	// 控制面写的原因（里面可能拼着参数名）：整句是别人写的一段。
	// 按参数名存（没有原型的表，`constructor` 这样的参数名也是普通的键）。
	const result = table<TextPart[]>();
	if (!Array.isArray(details)) return result;
	for (const issue of details as Array<{ path?: unknown; message?: unknown }>) {
		const path = issue.path;
		if (!Array.isArray(path) || path[0] !== "body" || path[1] !== "params") continue;
		const index = path[2];
		const name = typeof index === "number" ? params[index]?.name : undefined;
		if (name !== undefined && typeof issue.message === "string" && own(result, name) === undefined)
			setOwn(result, name, [untrusted(issue.message)]);
	}
	return result;
}

/**
 * 运行抽屉里预设锁定的值的只读文字（只能放纯文字的输入框）；没有时（数字、开关）控件照常显示自己的值（没有可以藏东西的地方）。
 * 引用写「密钥 名字」；`json` 参数的值写成 JSON（`jsonParts`：字符串带引号，字符串 `"false"` 和布尔值 `false`、字符串 `"[]"` 和空数组分得开），
 * 字符串参数的值是它自己（`valueParts`）；看不见的字符都在各自的边界上写出来。secret 参数的打码值照原样。可编辑的值和触发的数据不经这里。
 */
export function lockedText(
	q: PresetView["params"][number] | undefined,
	p: ParamDeclView,
): string | undefined {
	if (!q) return undefined;
	if ("secret_ref" in q) return untrustedPartsPlain(presetParamParts(q));
	if (p.type === "json" && !q.secret) return untrustedPartsPlain(jsonParts(q.value));
	return p.type === "string" || p.type === "json"
		? untrustedPartsPlain(presetParamParts(q))
		: undefined;
}
