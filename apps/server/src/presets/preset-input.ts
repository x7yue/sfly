import { type ParamDeclaration, type PresetParamInput, SECRET_MASK } from "@sfly/schema";
import { presetProblems } from "./preset-validity.js";
import { keepProblem, NOTHING_SAVED, type PresetRow, presetSecretNames } from "./preset-view.js";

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
 * （docs/SEMANTICS.md §6「运行预设」）：至少一个；不重复；已声明且符合类型（{@link presetProblems}）；
 * 有值，字符串不为空。secret 参数和其他参数一样检查。通过时返回「参数名 → 值」和值的 secret 标记（ADR 0033）：新给的值按现在的声明定，
 * 沿用的值带着原来的标记。
 *
 * `saved` 是这个预设现在保存的值和标记，修改时给，新建时没有（错误的原因按新建还是修改来写）。`{name, keep: true}` 沿用其中 secret 的值：
 * 参数必须按 secret 对待（{@link presetSecretNames}），预设里必须已经有值；沿用的值也照常检查，对不上新类型时要重新给值。
 */
export function checkPresetParams(
	params: readonly PresetParamInput[],
	declarations: readonly ParamDeclaration[],
	saved?: Pick<PresetRow, "values" | "secretParams">,
): { values: Record<string, unknown>; secretParams: string[] } | { issues: PresetIssue[] } {
	const issues: PresetIssue[] = [];
	const at = (path: Array<string | number>, message: string) =>
		issues.push({ code: "custom", path: ["body", "params", ...path], message });
	if (declarations.length === 0) {
		at([], `入口节点没有声明参数，不能${saved ? "修改运行预设的参数" : "新建运行预设"}`);
		return { issues };
	}
	if (params.length === 0) {
		at([], "至少要有一个预设参数");
		return { issues };
	}
	const declared = new Map(declarations.map((d) => [d.name, d]));
	const secrets = presetSecretNames(saved ?? { secretParams: [] }, declarations);
	const marked = new Set(saved?.secretParams ?? []);
	const values: Record<string, unknown> = {};
	const secretParams: string[] = [];
	const seen = new Set<string>();
	params.forEach((param, i) => {
		const { name } = param;
		const kept = param.keep === true;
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
		if (kept && param.value !== undefined) {
			at([i, "keep"], `参数 ${name} 不能同时给 value 和 keep`);
			return;
		}
		if (kept) {
			const problem = keepProblem(name, declarations, saved ?? NOTHING_SAVED);
			if (problem !== undefined) {
				at([i, "keep"], problem);
				return;
			}
			values[name] = saved?.values[name];
			if (marked.has(name)) secretParams.push(name);
			return;
		}
		const value = param.value;
		if (secrets.has(name) && value === SECRET_MASK) {
			at(
				[i, "value"],
				`参数 ${name} 的值是 ${SECRET_MASK}：这是读取时给 secret 参数打的码，不是值。沿用预设里原来的值写 keep，要换就给真正的值`,
			);
			return;
		}
		const [problem] = presetProblems({ [name]: value }, declarations);
		if (value === undefined || value === null) at([i, "value"], `参数 ${name} 要填一个值`);
		else if (problem?.reason === "type_mismatch") {
			at([i, "value"], `参数 ${name} 的值必须是 ${decl.type} 类型`);
		} else if (typeof value === "string" && value.trim() === "") {
			at([i, "value"], `参数 ${name} 不能为空`);
		} else {
			values[name] = value;
			// 新给的值按现在的声明定标记（ADR 0033）。
			if (decl.secret === true) secretParams.push(name);
		}
	});
	return issues.length > 0 ? { issues } : { values, secretParams };
}
