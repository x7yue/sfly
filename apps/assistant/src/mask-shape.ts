/**
 * 按 zod 模式给一个值里的字符串打码：协议值（`literal`、`enum`、`uuid`，和登记过的标识）原样保留，别的字符串都是自由文本，
 * 按值打码。`compileShape` 把模式编成一棵形状树（编一次），`maskByShape` 按树处理一个值。对不上模式的地方（`union`
 * 选不到分支、模式里没有的键、不认识的节点）整段按自由文本打码，不抛、不放行，并通过 `onFallback` 报出位置（不带内容）。
 */

/** 打码用的东西：{@link Redactor} 满足它。 */
export interface Masker {
	redact(text: string): string;
	readonly empty: boolean;
}

export type Shape =
	| { kind: "keep" }
	| { kind: "text" }
	| { kind: "free" }
	| { kind: "object"; fields: Map<string, Shape> }
	| { kind: "array"; element: Shape }
	| { kind: "union"; branches: Array<{ literals: Array<[string, unknown]>; shape: Shape }> };

export interface CompiledShape {
	shape: Shape;
	/** 不认识的节点（每条是「分支:路径:种类」）：这些位置按自由文本处理。 */
	unknownNodes: string[];
}

interface ZodNode {
	_zod?: { def?: Record<string, unknown>; bag?: Record<string, unknown> };
}

const PASS_THROUGH = new Set([
	"optional",
	"nullable",
	"default",
	"readonly",
	"prefault",
	"nonoptional",
]);
const PLAIN = new Set(["number", "int", "boolean", "null", "undefined", "bigint", "date"]);

const defOf = (node: unknown) => (node as ZodNode | undefined)?._zod?.def;

/** 一个对象分支里的字面字段（判别用）。 */
function literalsOf(shape: Record<string, unknown>): Array<[string, unknown]> {
	const out: Array<[string, unknown]> = [];
	for (const [key, node] of Object.entries(shape)) {
		const def = defOf(node);
		if (def?.type === "literal") out.push([key, (def.values as unknown[])[0]]);
	}
	return out;
}

/** 分支的名字（登记协议路径用）：`type`，有 `kind` 时 `type/kind`。 */
function labelOf(literals: Array<[string, unknown]>): string {
	const pick = (key: string) => literals.find(([k]) => k === key)?.[1];
	return [pick("type"), pick("kind")].filter((v) => typeof v === "string").join("/");
}

/**
 * 把模式编成形状树。`protocolPaths` 是登记为协议的普通字符串叶子，写成 `<分支>.<路径>`（分支见 {@link labelOf}，路径里数组写 `[]`）。
 */
export function compileShape(schema: unknown, protocolPaths: ReadonlySet<string>): CompiledShape {
	const unknownNodes: string[] = [];
	const unknown = (branch: string, path: string, type: unknown): Shape => {
		unknownNodes.push(`${branch}:${path}:${String(type)}`);
		return { kind: "free" };
	};
	const walk = (node: unknown, branch: string, path: string): Shape => {
		const def = defOf(node);
		if (!def) return unknown(branch, path, "nodef");
		const type = def.type;
		if (typeof type === "string" && PASS_THROUGH.has(type))
			return walk(def.innerType, branch, path);
		if (type === "literal" || type === "enum") return { kind: "keep" };
		if (type === "string") {
			const format = def.format ?? (node as ZodNode)._zod?.bag?.format;
			if (format === "uuid" || protocolPaths.has(`${branch}.${path}`)) return { kind: "keep" };
			return { kind: "text" };
		}
		if (typeof type === "string" && PLAIN.has(type)) return { kind: "keep" };
		if (type === "array") return { kind: "array", element: walk(def.element, branch, `${path}[]`) };
		if (type === "object") {
			const fields = new Map<string, Shape>();
			for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
				fields.set(key, walk(child, branch, path === "" ? key : `${path}.${key}`));
			}
			return { kind: "object", fields };
		}
		if (type === "union") {
			const branches: Array<{ literals: Array<[string, unknown]>; shape: Shape }> = [];
			let opaque = false;
			const add = (option: unknown) => {
				const optionDef = defOf(option);
				if (optionDef?.type === "union") {
					for (const inner of optionDef.options as unknown[]) add(inner);
					return;
				}
				if (optionDef?.type !== "object") {
					opaque = true;
					return;
				}
				const optionShape = optionDef.shape as Record<string, unknown>;
				const literals = literalsOf(optionShape);
				branches.push({ literals, shape: walk(option, labelOf(literals), path) });
			};
			for (const option of def.options as unknown[]) add(option);
			if (opaque || branches.length === 0) return unknown(branch, path, "union");
			return { kind: "union", branches };
		}
		return unknown(branch, path, type);
	};
	return { shape: walk(schema, "", ""), unknownNodes };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** 整个值里的字符串（含键）都打码。 */
function maskAll(masker: Masker, value: unknown): unknown {
	if (typeof value === "string") return masker.redact(value);
	if (Array.isArray(value)) return value.map((item) => maskAll(masker, item));
	if (isObject(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [masker.redact(key), maskAll(masker, item)]),
		);
	}
	return value;
}

/** 按形状树给 `value` 里的字符串打码。`onFallback(位置)` 在整段按自由文本处理时调用（位置只有字段路径，没有内容）。 */
export function maskByShape(
	shape: Shape,
	value: unknown,
	masker: Masker,
	onFallback?: (where: string) => void,
	where = "",
): unknown {
	const fallback = (reason: string): unknown => {
		onFallback?.(`${where === "" ? "(root)" : where}：${reason}`);
		return maskAll(masker, value);
	};
	switch (shape.kind) {
		case "keep":
			return typeof value === "object" && value !== null ? fallback("不是单个值") : value;
		case "free":
			return maskAll(masker, value);
		case "text":
			if (typeof value === "string") return masker.redact(value);
			return typeof value === "object" && value !== null ? fallback("不是字符串") : value;
		case "array":
			if (!Array.isArray(value)) return fallback("不是数组");
			return value.map((item) =>
				maskByShape(shape.element, item, masker, onFallback, `${where}[]`),
			);
		case "object": {
			if (!isObject(value)) return fallback("不是对象");
			const out: Record<string, unknown> = {};
			let extra = false;
			for (const [key, item] of Object.entries(value)) {
				const field = shape.fields.get(key);
				if (field) {
					out[key] = maskByShape(
						field,
						item,
						masker,
						onFallback,
						where === "" ? key : `${where}.${key}`,
					);
				} else {
					extra = true;
					out[masker.redact(key)] = maskAll(masker, item);
				}
			}
			if (extra) onFallback?.(`${where === "" ? "(root)" : where}：模式里没有的键`);
			return out;
		}
		case "union": {
			if (!isObject(value)) return fallback("不是对象");
			const hit = shape.branches.find(({ literals }) => literals.every(([k, v]) => value[k] === v));
			return hit
				? maskByShape(hit.shape, value, masker, onFallback, where)
				: fallback("选不到分支");
		}
	}
}
