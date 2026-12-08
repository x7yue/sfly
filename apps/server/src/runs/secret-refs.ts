import type { ParamDeclaration } from "@sfly/schema";

/** 引用项目密钥的检查结果：预设固定的参数（取 `refs` 里第一个命中的），或逐条的问题；都没有时是 undefined。 */
export type SecretRefCheck =
	| { locked: readonly [string, string] }
	| { problems: string[] }
	| undefined;

/**
 * 触发请求里引用的项目密钥（#503）：先看是不是预设固定的，再逐个看参数声明了没有、有没有同时在 params 里给值。
 * 都按 `refs` 的顺序，先到先得。名字都先建一次集合再查。
 */
export function secretRefProblems(
	refs: readonly (readonly [string, string])[],
	declarations: readonly ParamDeclaration[],
	presetParams: readonly string[],
	given: Record<string, unknown>,
): SecretRefCheck {
	const preset = new Set(presetParams);
	const locked = refs.find(([param]) => preset.has(param));
	if (locked) return { locked };
	const declared = new Set(declarations.map((d) => d.name));
	const problems = refs.flatMap(([param]) => {
		if (!declared.has(param)) return [`参数 ${param} 没有声明，不能引用密钥`];
		if (Object.hasOwn(given, param)) {
			return [`参数 ${param} 不能同时在 params 里给值、又在 secret_refs 里引用密钥`];
		}
		return [];
	});
	return problems.length > 0 ? { problems } : undefined;
}
