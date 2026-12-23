import { sameJson } from "@sfly/orchestration";
import {
	type ParamDeclView,
	type PresetParamView,
	type PresetView,
	SECRET_MASK,
	SecretName,
} from "@sfly/schema";
import { z } from "zod";
import { own } from "#/lib/own";

/**
 * 运行抽屉的入口参数表单（纯逻辑，有单测）：按入口节点声明的参数生成初始值、zod 校验与触发参数。
 * 表单里的值：布尔参数是开关（boolean），其余都是输入框里的文本。单个参数的换算与校验
 * （{@link fieldValue}、{@link fieldSchema}、{@link toParamValue}）也给运行预设的编辑表单用。
 * 运行预设的选用（能不能选、默认选哪个、换预设时字段怎么变）在 presets/preset-selection.ts。
 */

export type FieldValue = string | boolean;
export type FormValues = Record<string, FieldValue>;

/**
 * secret 参数的默认值引用了项目密钥（`secret_ref`）：值读不到，表单里留空，触发时由控制面取密钥当时的值。
 * 没有动过这个字段（留空，布尔参数是「使用默认值」）时它不放进触发的参数（{@link toParams}）。
 */
export const hasSecretRef = (p: ParamDeclView): boolean =>
	p.secret === true && p.secret_ref !== undefined;

/** 必填且没有默认值（也没有引用密钥）：留空时不能触发。 */
const mustFill = (p: ParamDeclView) =>
	p.required === true && p.default === undefined && !hasSecretRef(p);

/** 参数值 → 表单里的值；没有值时布尔参数是关，其余为空。 */
export function fieldValue(p: ParamDeclView, value: unknown): FieldValue {
	if (p.type === "boolean") return value === true;
	if (value === undefined || value === null) return "";
	return p.type === "json" ? JSON.stringify(value) : String(value);
}

/**
 * 运行预设参数预填到运行抽屉表单里的初始值：引用项目密钥（或标成 secret）的参数留空（沿用预设密钥，绝不填原值或掩码）；
 * 普通预设参数按声明类型换算，直接可编辑。
 */
export function presetFieldValue(p: ParamDeclView, presetParam: PresetParamView): FieldValue {
	if ("secret_ref" in presetParam || presetParam.secret) return "";
	return fieldValue(p, presetParam.value);
}

/**
 * 表单里的值是否和目标参数值相等：布尔直接比，数字按数值比（留空不算），JSON 按解析之后的内容比
 * （对象不看键的顺序，数组看顺序，`sameJson`），字符串原样比。
 */
export function sameParamValue(
	param: ParamDeclView,
	value: FieldValue | undefined,
	target: unknown,
): boolean {
	if (param.type === "boolean") return value === target;
	if (typeof value !== "string") return false;
	if (param.type === "number") return value.trim() !== "" && Number(value) === target;
	if (param.type === "json") {
		try {
			return sameJson(JSON.parse(value), target);
		} catch {
			return false;
		}
	}
	return value === target;
}

/**
 * 参数的默认值在表单里的值。secret 参数的默认值是对密钥的引用，读不到值，表单里是空的（{@link hasSecretRef}）：布尔参数是空串，
 * 表示「没选」，和「选了关」（false）区分开，触发时前者用默认值、后者传 false。
 */
export function defaultFieldValue(p: ParamDeclView): FieldValue {
	if (p.type === "boolean" && hasSecretRef(p)) return "";
	return fieldValue(p, p.secret ? undefined : p.default);
}

/**
 * 现在填的就是默认值（#1086：一样时不再写「默认 X」）。
 */
export function sameAsDefault(param: ParamDeclView, value: FieldValue | undefined): boolean {
	return typeof value === "string" && sameParamValue(param, value, param.default);
}

/**
 * 某个预设参数在运行抽屉里是否已被临时修改：
 * - 引用项目密钥的预设参数：切到「改用其他项目密钥」并填了不同的密钥名，或在临时值模式里填了任何值（布尔选了 true/false），
 *   即视为已临时修改；绝不与原密钥的值做比较；
 * - 普通预设参数：值与预设保存的值不同（按 {@link sameParamValue} 比较）即视为已临时修改，改回相同值不算修改。
 */
export function isPresetParamOverridden(
	param: ParamDeclView,
	presetParam: PresetParamView,
	value: FieldValue | undefined,
	refOverride?: string,
): boolean {
	if ("secret_ref" in presetParam) {
		if (refOverride !== undefined) {
			const trimmed = refOverride.trim();
			return trimmed !== "" && trimmed !== presetParam.secret_ref;
		}
		if (typeof value === "boolean") return true;
		return typeof value === "string" && value.trim() !== "";
	}
	return !sameParamValue(param, value, presetParam.value);
}

/** 临时改用项目密钥时校验密钥名；合格返回 undefined。 */
export function refOverrideError(ref: string): string | undefined {
	const trimmed = ref.trim();
	if (trimmed === "") return "请填项目密钥的名字";
	return SecretName.safeParse(trimmed).error?.issues[0]?.message;
}

/** 值里有没有掩码：按 secret 值打码过的值（字符串里、JSON 的键和值里），原值读不回来（#485）。 */
export function containsMask(value: unknown): boolean {
	if (typeof value === "string") return value.includes(SECRET_MASK);
	if (Array.isArray(value)) return value.some(containsMask);
	if (value !== null && typeof value === "object") {
		return Object.entries(value).some(([key, v]) => key.includes(SECRET_MASK) || containsMask(v));
	}
	return false;
}

/**
 * 「再次运行」时不能沿用的普通参数：上一次的值里含有 secret 值，运行视图给的是打码后的值。预填它，不改就触发，
 * 节点拿到的是带掩码的值。这些参数不预填（用默认值），表单里写明原因。只在预填的一侧处理：普通的值也可能恰好含有
 * 六个星号，控制面直接拒绝会误伤。
 */
export function maskedRerunParams(
	decls: ParamDeclView[],
	initial?: Record<string, unknown>,
): Set<string> {
	return new Set(
		decls
			.filter((p) => initial && !p.secret && Object.hasOwn(initial, p.name))
			.filter((p) => containsMask(initial?.[p.name]))
			.map((p) => p.name),
	);
}

function initialValue(p: ParamDeclView, initial?: Record<string, unknown>): FieldValue {
	return initial && !p.secret && Object.hasOwn(initial, p.name) && !containsMask(initial[p.name])
		? fieldValue(p, initial[p.name])
		: defaultFieldValue(p);
}

/**
 * 初始值：给了 initial（再次运行时为上次运行的参数）时沿用它，secret 参数和值里含有掩码的参数
 * （{@link maskedRerunParams}）除外；否则用声明的默认值。
 */
export function initialValues(
	decls: ParamDeclView[],
	initial?: Record<string, unknown>,
): FormValues {
	return Object.fromEntries(decls.map((p) => [p.name, initialValue(p, initial)]));
}

const isJson = (text: string) => {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
};

/**
 * 一个参数的校验规则；`required` 时留空报「必填」（默认是必填且没有默认值的参数）。
 * secret 的布尔参数可以是「没选」（空串，{@link defaultFieldValue}）：`required`（运行预设固定的值，必须选一个）时报「必填」。
 */
export function fieldSchema(
	p: ParamDeclView,
	required = mustFill(p),
): z.ZodType<FieldValue, FieldValue> {
	if (p.type === "boolean" && p.secret) {
		return z.union([z.boolean(), z.literal("")]).superRefine((value, ctx) => {
			if (value === "" && required) ctx.addIssue({ code: "custom", message: "必填" });
		}) as z.ZodType<FieldValue, FieldValue>;
	}
	if (p.type === "boolean") return z.boolean();
	return z.string().superRefine((raw, ctx) => {
		const text = raw.trim();
		if (text === "") {
			if (required) ctx.addIssue({ code: "custom", message: "必填" });
			return;
		}
		if (p.type === "number" && !Number.isFinite(Number(text))) {
			ctx.addIssue({ code: "custom", message: "需要一个数字" });
		} else if (p.type === "json" && !isJson(text)) {
			ctx.addIssue({ code: "custom", message: "不是合法的 JSON" });
		}
	});
}

/**
 * 表单值的校验规则：错误信息挂在对应字段上（TanStack Form 按 path 分发到字段）。`key` 是参数名对应的字段名，
 * 触发表单里是 {@link paramField}。
 *
 * 给了 `preset` 时，预设里引用项目密钥的参数留空表示沿用预设密钥，即使声明为必填也允许留空；
 * 若该参数在 `refOverrides` 中切到了「改用其他项目密钥」模式，则不校验普通值框（由密钥名校验负责）。
 */
export function paramsSchema(
	decls: ParamDeclView[],
	key: (name: string) => string = (name) => name,
	preset?: PresetView,
	refOverrides: Readonly<Record<string, string>> = {},
): z.ZodType<FormValues, FormValues> {
	const presetRefs = new Set(
		preset?.params.filter((q) => "secret_ref" in q).map((q) => q.name) ?? [],
	);
	return z.object(
		Object.fromEntries(
			decls.map((p) => {
				if (Object.hasOwn(refOverrides, p.name))
					return [key(p.name), z.union([z.string(), z.boolean()])];
				// 预设引用了项目密钥的参数（包括普通布尔参数引用了密钥时）：留空（空串）表示沿用预设密钥，允许留空。
				if (presetRefs.has(p.name)) {
					const asSecret: ParamDeclView = p.secret ? p : { ...p, secret: true };
					return [key(p.name), fieldSchema(asSecret, false)];
				}
				return [key(p.name), fieldSchema(p)];
			}),
		),
	);
}

/**
 * 触发表单里参数对应的字段名（#917）：TanStack Form 按字段名在普通对象上记字段的状态（`fieldMeta[name]`），参数名是
 * `constructor`、`toString` 这类原型上的名字时读到原型上的函数，抽屉渲染出错、触发不了。字段名统一加上前缀，
 * 进出表单时换回参数名（{@link toParamFields}、{@link fromParamFields}）。
 */
export const paramField = (name: string): string => `param:${name}`;

/** 按参数名的表单值 → 按字段名的。 */
export const toParamFields = (values: FormValues): FormValues =>
	Object.fromEntries(Object.entries(values).map(([name, value]) => [paramField(name), value]));

/** 按字段名的表单值 → 按参数名的（不是参数字段的去掉）。 */
export const fromParamFields = (values: FormValues): FormValues =>
	Object.fromEntries(
		Object.entries(values).flatMap(([field, value]) =>
			field.startsWith(paramField("")) ? [[field.slice(paramField("").length), value]] : [],
		),
	);

/** 已通过校验的一个表单值 → 参数值：数字与 JSON 按类型解析；留空时为 undefined。 */
export function toParamValue(p: ParamDeclView, value: FieldValue | undefined): unknown {
	if (typeof value === "boolean") return value;
	const text = (value ?? "").trim();
	if (text === "") return undefined;
	if (p.type === "number") return Number(text);
	if (p.type === "json") return JSON.parse(text);
	return value;
}

/**
 * 已通过校验的表单值 → 触发参数；留空的参数不传（控制面按默认值填充）：没有动过的 secret 参数（任何类型，
 * 布尔参数是「使用默认值」）不放进触发的参数里，控制面按引用的密钥填入。
 */
export function toParams(decls: ParamDeclView[], values: FormValues): Record<string, unknown> {
	// 按条目收集、一次建出对象（#917）：升级前的版本里可能有叫 `__proto__` 的参数，往普通对象上按这个名字赋值
	// 留不下自有的键，值是对象时还会改掉原型。
	return Object.fromEntries(
		decls.flatMap((p) => {
			const value = toParamValue(p, Object.hasOwn(values, p.name) ? values[p.name] : undefined);
			return value === undefined ? [] : [[p.name, value]];
		}),
	);
}

/**
 * 运行抽屉表单提交体（含可选运行预设与本次临时覆盖）：
 * - 未选预设时，与 {@link toParams} 一致；
 * - 选中预设时：
 *   - 引用项目密钥的预设参数：开了 `refOverrides` 且填了不同于预设的密钥名时放进 `secret_refs`；
 *     否则填了临时值时放进 `params`；留空则不传（沿用预设密钥）；
 *   - 普通预设参数：与预设保存的值相同时不传（沿用预设值）；改成了别的值时放进 `params`
 *     （被清空的可选参数传默认值或 null，避免悄悄回退到预设值）；
 *   - 非预设参数照常按 {@link toParamValue} 填入 `params`。
 */
export function toTriggerBody(
	decls: ParamDeclView[],
	values: FormValues,
	preset?: PresetView,
	refOverrides: Readonly<Record<string, string>> = {},
): {
	params: Record<string, unknown>;
	preset?: string;
	secret_refs?: Record<string, string>;
} {
	if (!preset) return { params: toParams(decls, values) };
	const presetMap = new Map(preset.params.map((q) => [q.name, q]));
	const paramEntries: [string, unknown][] = [];
	const refEntries: [string, string][] = [];
	for (const p of decls) {
		const q = presetMap.get(p.name);
		const raw = own(values, p.name);
		if (!q) {
			const val = toParamValue(p, raw);
			if (val !== undefined) paramEntries.push([p.name, val]);
			continue;
		}
		if ("secret_ref" in q) {
			const ref = own(refOverrides, p.name);
			if (ref !== undefined) {
				const trimmed = ref.trim();
				if (trimmed !== "" && trimmed !== q.secret_ref) refEntries.push([p.name, trimmed]);
			} else {
				const val = toParamValue(p, raw);
				if (val !== undefined) paramEntries.push([p.name, val]);
			}
			continue;
		}
		if (sameParamValue(p, raw, q.value)) continue;
		const val = toParamValue(p, raw);
		paramEntries.push([p.name, val !== undefined ? val : (p.default ?? null)]);
	}
	const body: {
		params: Record<string, unknown>;
		preset: string;
		secret_refs?: Record<string, string>;
	} = {
		params: Object.fromEntries(paramEntries),
		preset: preset.id,
	};
	if (refEntries.length > 0) body.secret_refs = Object.fromEntries(refEntries);
	return body;
}
