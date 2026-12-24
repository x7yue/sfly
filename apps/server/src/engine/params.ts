import { isDeepStrictEqual } from "node:util";
import { type ParamDeclaration, SECRET_MASK } from "@sfly/schema";

/**
 * 值是否符合参数声明的类型（docs/SEMANTICS.md §2.1）：不做类型转换，`json` 接受任何值。
 * 触发时补参数和判断运行预设是否可用（src/presets/preset-validity.ts）用的都是它。
 */
export function matchesParamType(type: ParamDeclaration["type"], value: unknown): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "boolean":
			return typeof value === "boolean";
		case "json":
			return true;
	}
}

/**
 * 用运行预设的值合并本次触发的参数（ADR 0024 及后续修订 #1448），之后照常补默认值、检查类型（{@link fillParams}）。
 * - 未在请求中给出的预设参数沿用预设的值（普通值或预设引用的项目密钥）；
 * - 在 `providedParams` 里传值或在 `providedRefs` 里引用项目密钥的预设参数，覆盖本次运行的值（仅本次生效）；
 * - 返回合并后的参数（`params`，不含 `providedRefs` 即将解出的值，调用方再合并 `providedRefs` 解出的值）、
 *   本次仍生效的预设密钥引用（`presetRefs`：被本次 `providedParams` 覆盖的预设引用不再保留），
 *   以及被临时修改了的预设参数名集合（`overridden`）：
 *   - 普通预设参数：改为引用项目密钥，或传了与预设不同的值（按 JSON 深比较）计为覆盖；传相同的值不算覆盖；
 *   - 引用项目密钥的预设参数（`presetSecretRefs`）：传了任何临时值，或传了不同的密钥名计为覆盖；
 *     绝不与原密钥的值做比较，避免通过是否计为覆盖推断出密钥原值；传与预设相同的密钥名不算覆盖。
 */
export function withPresetValues(
	providedParams: Record<string, unknown>,
	providedRefs: Record<string, string>,
	presetValues: Record<string, unknown>,
	presetSecretRefs: Record<string, string>,
): {
	params: Record<string, unknown>;
	presetRefs: Record<string, string>;
	overridden: Set<string>;
} {
	const overridden = new Set<string>();
	const paramEntries: [string, unknown][] = [];
	const refEntries: [string, string][] = [];

	// 1. 预设里引用项目密钥的参数：未覆盖时保留引用和解出的值；被 params 临时值或不同的 secret_ref 覆盖时计入 overridden。
	for (const [name, presetSecret] of Object.entries(presetSecretRefs)) {
		if (Object.hasOwn(providedParams, name)) {
			overridden.add(name);
		} else if (Object.hasOwn(providedRefs, name)) {
			if (providedRefs[name] !== presetSecret) overridden.add(name);
		} else {
			refEntries.push([name, presetSecret]);
			if (Object.hasOwn(presetValues, name)) paramEntries.push([name, presetValues[name]]);
		}
	}

	// 2. 预设里的普通参数：未覆盖时沿用预设值；改为引用密钥或传了不同的值（JSON 深比较）计入 overridden。
	for (const [name, value] of Object.entries(presetValues)) {
		if (Object.hasOwn(presetSecretRefs, name)) continue;
		if (Object.hasOwn(providedRefs, name)) {
			overridden.add(name);
		} else if (Object.hasOwn(providedParams, name)) {
			if (!isDeepStrictEqual(providedParams[name], value)) overridden.add(name);
		} else {
			paramEntries.push([name, value]);
		}
	}

	// 3. 请求里显式传入的所有 params（包含对预设参数的覆盖和非预设参数）。
	for (const [name, value] of Object.entries(providedParams)) {
		paramEntries.push([name, value]);
	}

	return {
		params: Object.fromEntries(paramEntries),
		presetRefs: Object.fromEntries(refEntries),
		overridden,
	};
}

/**
 * 调用方给的 secret 参数里，值恰好是占位符 `******`（SECRET_MASK）的参数名。读取接口把 secret 的值打成 `******`，
 * 把读到的占位符当成值传回来（自建页面、旧版本控制台的触发表单就是这样）会让节点悄悄拿着 `******` 去跑，所以触发时拒绝，
 * 让调用方不传这个参数（用默认值）或给真正的值。普通参数没有打码，值可以是 `******`。
 */
export function placeholderParams(
	declarations: readonly ParamDeclaration[],
	provided: Record<string, unknown>,
): string[] {
	return declarations
		.filter((d) => d.secret && Object.hasOwn(provided, d.name) && provided[d.name] === SECRET_MASK)
		.map((d) => d.name);
}

/**
 * 计算链的入口参数（docs/SEMANTICS.md §2.1）：先填默认值，再用传入的值覆盖。
 * 缺少必填参数、传入未声明的参数或类型不符时返回错误。没有值的可选参数为 null。
 */
export function fillParams(
	declarations: ParamDeclaration[],
	provided: Record<string, unknown>,
): { params: Record<string, unknown> } | { errors: string[] } {
	const errors: string[] = [];
	const declared = new Map(declarations.map((d) => [d.name, d]));
	for (const name of Object.keys(provided)) {
		if (!declared.has(name)) errors.push(`unknown param: ${name}`);
	}
	const missing: string[] = [];
	// 按条目收集、一次建出对象（#917）：升级前保存的版本里可能有叫 `__proto__` 的参数，往普通对象上按这个名字赋值会改掉原型。
	const entries: [string, unknown][] = [];
	for (const decl of declarations) {
		const value = Object.hasOwn(provided, decl.name) ? provided[decl.name] : decl.default;
		if (value === undefined || value === null) {
			if (decl.required) missing.push(decl.name);
			entries.push([decl.name, null]);
			continue;
		}
		if (!matchesParamType(decl.type, value)) {
			errors.push(`param ${decl.name} must be of type ${decl.type}`);
		}
		entries.push([decl.name, value]);
	}
	if (missing.length > 0) errors.unshift(`missing required params: ${missing.join(", ")}`);
	return errors.length > 0 ? { errors } : { params: Object.fromEntries(entries) };
}
