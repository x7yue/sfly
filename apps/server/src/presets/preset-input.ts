import {
	type ParamDeclaration,
	type PresetParamInput,
	SECRET_MASK,
	SecretName,
} from "@sfly/schema";
import { presetProblems } from "./preset-validity.js";

/**
 * `invalid_preset` 的 details 里的一项：和请求校验失败时的 zod issue 同一种格式，
 * `path` 指出字段（如 `["body", "params", 0, "value"]`），`message` 写明原因。
 */
export interface PresetIssue {
	code: "custom";
	path: Array<string | number>;
	message: string;
}

/**
 * 新建（以及修改时给了 `params`）运行预设时，对照最新版本入口节点的参数声明检查预设参数的完整清单
 * （docs/SEMANTICS.md §6「运行预设」）：至少一个；不重复；已声明；`value` 和 `secret_ref` 正好给一个。
 * 给值的：参数现在声明为 secret 时不行（只能引用项目密钥，ADR 0034）；符合类型（{@link presetProblems}），字符串不为空。
 * 引用的：只看名字，密钥在不在由调用方在事务里查（`preset-store.ts`）。通过时返回「参数名 → 值」和「参数名 → 密钥名」。
 *
 * `updating` 只影响错误的说法（新建还是修改）。
 */
export function checkPresetParams(
	params: readonly PresetParamInput[],
	declarations: readonly ParamDeclaration[],
	updating = false,
):
	| { values: Record<string, unknown>; secretRefs: Record<string, string> }
	| { issues: PresetIssue[] } {
	const issues: PresetIssue[] = [];
	const at = (path: Array<string | number>, message: string) =>
		issues.push({ code: "custom", path: ["body", "params", ...path], message });
	if (declarations.length === 0) {
		at([], `入口节点没有声明参数，不能${updating ? "修改运行预设的参数" : "新建运行预设"}`);
		return { issues };
	}
	if (params.length === 0) {
		at([], "至少要有一个预设参数");
		return { issues };
	}
	const declared = new Map(declarations.map((d) => [d.name, d]));
	// 参数名可以是 `__proto__`、`constructor` 这类名字（声明的规则允许）：只用条目收集，再一次建出对象，不往普通对象上按名字赋值
	// （给 `__proto__` 赋值改的是原型，不产生自有属性）。
	const values: [string, unknown][] = [];
	const secretRefs: [string, string][] = [];
	const seen = new Set<string>();
	params.forEach((param, i) => {
		const { name, value, secret_ref: ref } = param;
		if (seen.has(name)) {
			at([i, "name"], `参数 ${name} 重复了`);
			return;
		}
		seen.add(name);
		const decl = declared.get(name);
		if (!decl) {
			at([i, "name"], `参数 ${name} 没有声明`);
			return;
		}
		if (ref !== undefined) {
			if (value !== undefined) at([i, "secret_ref"], `参数 ${name} 不能同时给 value 和 secret_ref`);
			else if (!SecretName.safeParse(ref).success) {
				at([i, "secret_ref"], "密钥名是 1 到 64 个字母（任何文字）、数字、_、-、.");
			} else secretRefs.push([name, ref]);
			return;
		}
		if (decl.secret) {
			at(
				[i, "value"],
				`参数 ${name} 是 secret 参数：预设里要引用项目密钥（secret_ref），不能直接给值${value === SECRET_MASK ? `（${SECRET_MASK} 是读取时打的码，不是值）` : ""}`,
			);
			return;
		}
		const [problem] = presetProblems({ values: { [name]: value }, secretRefs: {} }, declarations);
		if (value === undefined || value === null) {
			at([i, "value"], `参数 ${name} 要填一个值（value），或者引用项目密钥（secret_ref）`);
		} else if (problem?.reason === "type_mismatch") {
			at([i, "value"], `参数 ${name} 的值必须是 ${decl.type} 类型`);
		} else if (typeof value === "string" && value.trim() === "") {
			at([i, "value"], `参数 ${name} 不能为空`);
		} else {
			values.push([name, value]);
		}
	});
	return issues.length > 0
		? { issues }
		: { values: Object.fromEntries(values), secretRefs: Object.fromEntries(secretRefs) };
}
