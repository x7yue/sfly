import type { ParamDeclaration } from "@sfly/schema";

/** 引用项目密钥的检查结果：逐条的问题；没有问题时是 undefined。 */
export type SecretRefCheck = { problems: string[] } | undefined;

/**
 * 触发请求里引用的项目密钥（#503，#1448 起允许覆盖运行预设参数）：逐个看参数声明了没有、有没有同时在 params 里给值。
 * 按 `refs` 的顺序收集；声明的名字先建一次集合再查。
 */
export function secretRefProblems(
	refs: readonly (readonly [string, string])[],
	declarations: readonly ParamDeclaration[],
	given: Record<string, unknown>,
): SecretRefCheck {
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
