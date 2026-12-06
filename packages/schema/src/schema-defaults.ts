import type { z } from "zod";

// 按 schema 里写的默认值，给文档里缺的字段补上；只补缺的，已有的值和不认识的字段原样保留。

type Def = { type: string; [key: string]: unknown };

const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** 这个选项适合这个值吗：值里有的、schema 里写成字面量或枚举的字段都对得上。 */
function fits(schema: z.ZodType, value: unknown): boolean {
	const def = defOf(schema);
	if (def.type === "union")
		return (def.options as z.ZodType[]).some((option) => fits(option, value));
	if (def.type !== "object") return true;
	if (!isRecord(value)) return false;
	for (const [key, field] of Object.entries(def.shape as Record<string, z.ZodType>)) {
		const fieldDef = defOf(field);
		if (fieldDef.type === "literal") {
			if (!(key in value) || !(fieldDef.values as unknown[]).includes(value[key])) return false;
		}
		if (fieldDef.type === "enum" && key in value) {
			if (!Object.values(fieldDef.entries as object).includes(value[key])) return false;
		}
	}
	return true;
}

/** 字段最外层的包裹链（穿过 optional、nullable、readonly）里第一个默认值。 */
function defaultOf(field: z.ZodType): { has: boolean; value?: unknown } {
	const def = defOf(field);
	if (def.type === "default" || def.type === "prefault")
		return { has: true, value: def.defaultValue };
	if (def.type === "optional" || def.type === "nullable" || def.type === "readonly") {
		return defaultOf(def.innerType as z.ZodType);
	}
	return { has: false };
}

/** 返回补全后的新值，入参不改。认不出的结构原样保留。 */
export function fillSchemaDefaults(schema: z.ZodType, value: unknown): unknown {
	const def = defOf(schema);
	switch (def.type) {
		case "default":
		case "prefault":
			return fillSchemaDefaults(def.innerType as z.ZodType, value);
		case "optional":
		case "nullable":
		case "readonly":
			return value === undefined || value === null
				? value
				: fillSchemaDefaults(def.innerType as z.ZodType, value);
		case "pipe":
			return fillSchemaDefaults(def.in as z.ZodType, value);
		case "array":
			return Array.isArray(value)
				? value.map((item) => fillSchemaDefaults(def.element as z.ZodType, item))
				: value;
		case "record":
			return isRecord(value)
				? Object.fromEntries(
						Object.entries(value).map(([key, item]) => [
							key,
							fillSchemaDefaults(def.valueType as z.ZodType, item),
						]),
					)
				: value;
		case "union": {
			const option = (def.options as z.ZodType[]).find((candidate) => fits(candidate, value));
			return option ? fillSchemaDefaults(option, value) : value;
		}
		case "object": {
			if (!isRecord(value)) return value;
			const out: Record<string, unknown> = { ...value };
			for (const [key, field] of Object.entries(def.shape as Record<string, z.ZodType>)) {
				const fallback = defaultOf(field);
				if (out[key] === undefined && fallback.has) out[key] = structuredClone(fallback.value);
				if (out[key] !== undefined) out[key] = fillSchemaDefaults(field, out[key]);
			}
			return out;
		}
		default:
			return value;
	}
}
