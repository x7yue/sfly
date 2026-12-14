import type { NodeTypeMetadata } from "@sfly/schema";
import { isInputOfType } from "./input-marker.js";

/**
 * 节点类型的输入或输出声明整理成查找表（按声明的对象缓存；目录里的节点类型不会改）。
 */

type Io = NodeTypeMetadata["inputs"] | NodeTypeMetadata["outputs"];
type JsonSchema = Record<string, unknown>;

interface Table {
	ordered?: readonly [string, JsonSchema][];
	typed: Map<string, readonly string[]>;
	typedSets: Map<string, ReadonlySet<string>>;
	typedRanks: Map<string, ReadonlyMap<string, number>>;
	requiredTyped: Map<string, readonly string[]>;
	requiredExcept: Map<string, readonly string[]>;
	required?: ReadonlySet<string>;
}

const tables = new WeakMap<Io, Table>();

function tableOf(io: Io): Table {
	let table = tables.get(io);
	if (!table) {
		table = {
			typed: new Map(),
			typedSets: new Map(),
			typedRanks: new Map(),
			requiredTyped: new Map(),
			requiredExcept: new Map(),
		};
		tables.set(io, table);
	}
	return table;
}

/**
 * 节点类型的字段（输入或输出），按 `order`（声明顺序）排列；order 里没有的键按原顺序排在后面。
 * 旧节点包没有 `order`（键顺序存进 PostgreSQL JSONB 后也留不下），保持 properties 的键序。
 */
export function orderedFields(io: Io): readonly [string, JsonSchema][] {
	const table = tableOf(io);
	if (table.ordered) return table.ordered;
	const entries = Object.entries(io.properties);
	const rank = new Map((io.order ?? []).map((name, i) => [name, i]));
	table.ordered = entries
		.map((entry, i) => ({ entry, key: rank.get(entry[0]) ?? rank.size + i }))
		.sort((a, b) => a.key - b.key)
		.map((e) => e.entry);
	return table.ordered;
}

/** 节点类型里某个扩展类型的输入名（按参数顺序）。 */
export function inputsOfType(io: Io, type: string): readonly string[] {
	const table = tableOf(io);
	let names = table.typed.get(type);
	if (!names) {
		names = orderedFields(io)
			.filter(([, schema]) => isInputOfType(schema, type))
			.map(([name]) => name);
		table.typed.set(type, names);
	}
	return names;
}

/** {@link inputsOfType} 的名字集合（判断一个输入是不是这个类型）。 */
export function inputSetOfType(io: Io, type: string): ReadonlySet<string> {
	const table = tableOf(io);
	let set = table.typedSets.get(type);
	if (!set) {
		set = new Set(inputsOfType(io, type));
		table.typedSets.set(type, set);
	}
	return set;
}

/** {@link inputsOfType} 里每个名字排第几（0 起）。 */
export function inputRankOfType(io: Io, type: string): ReadonlyMap<string, number> {
	const table = tableOf(io);
	let ranks = table.typedRanks.get(type);
	if (!ranks) {
		ranks = new Map(inputsOfType(io, type).map((name, i) => [name, i]));
		table.typedRanks.set(type, ranks);
	}
	return ranks;
}

/** 必填的输入名。 */
export function requiredInputSet(io: Io): ReadonlySet<string> {
	const table = tableOf(io);
	table.required ??= new Set(io.required ?? []);
	return table.required;
}

/** 某个扩展类型的输入里必填的（按参数顺序）。 */
export function requiredInputsOfType(io: Io, type: string): readonly string[] {
	const table = tableOf(io);
	let names = table.requiredTyped.get(type);
	if (!names) {
		const required = requiredInputSet(io);
		names = inputsOfType(io, type).filter((name) => required.has(name));
		table.requiredTyped.set(type, names);
	}
	return names;
}

/** 必填的输入里，不是某个扩展类型的那些（按声明的顺序）。 */
export function requiredInputsExceptType(io: Io, type: string): readonly string[] {
	const table = tableOf(io);
	let names = table.requiredExcept.get(type);
	if (!names) {
		const typed = inputSetOfType(io, type);
		names = (io.required ?? []).filter((name) => !typed.has(name));
		table.requiredExcept.set(type, names);
	}
	return names;
}
