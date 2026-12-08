import type { NodeTypeMetadata, StoredOrchestrationDocument } from "@sfly/schema";
import { runTask, type Task } from "./bounded-recursion.js";
import { devRefreshHint } from "./dev-node-types.js";
import { editDistance } from "./edit-distance.js";
import {
	inputSetOfType,
	orderedInputs,
	requiredInputSet,
	requiredInputsExceptType,
} from "./input-tables.js";
import { show } from "./json-text.js";
import {
	described,
	joined,
	type MessagePart,
	messageText,
	named,
	nodeNameParts,
	say,
} from "./message-parts.js";
import { nodeTypeOf, type PackageCatalog, referencesIn } from "./references.js";
import {
	clipText,
	DECLARED_LISTED_MAX,
	NAME_MAX_CHARS,
	setFullName,
	setMergedCount,
	VALUE_MAX_CHARS,
	WARNING_GENERATION_LIMIT,
} from "./warning-limits.js";

/**
 * 包节点输入的校验（docs/SEMANTICS.md §3.3 config_error「参数校验失败」）：按节点类型的输入 schema
 * （`sfly build` 由函数签名生成的 JSON Schema 子集：type、enum、anyOf、items、properties、required、
 * additionalProperties）检查必填和类型。派发前由控制面检查已解析的输入；静态检查只检查常量。
 */

type Io = NodeTypeMetadata["inputs"];
type JsonSchema = Record<string, unknown>;

export { orderedInputs } from "./input-tables.js";

/**
 * 输入或输出的说明：节点包用 `Annotated[类型, Doc("…")]` 写的，元信息里是这一项 schema 的 `description`。
 * 没写、写的不是字符串时为 undefined（旧版本的节点包都没有）。
 */
export function schemaDescription(schema: JsonSchema | undefined): string | undefined {
	const text = schema?.description;
	return typeof text === "string" && text !== "" ? text : undefined;
}

/** schema 的简短描述（错误信息用）。 */
export function describeSchema(schema: JsonSchema): string {
	return runTask(describing(schema));
}

function* describing(schema: JsonSchema): Task<string> {
	if (Array.isArray(schema.enum)) return `${schema.enum.map(show).join(" | ")} 之一`;
	if (Array.isArray(schema.anyOf)) {
		const parts: string[] = [];
		for (const sub of schema.anyOf as JsonSchema[]) parts.push(yield describing(sub));
		return parts.join(" | ");
	}
	if (typeof schema.type === "string") return schema.type;
	if (Array.isArray(schema.type)) return schema.type.join(" | ");
	return "任意值";
}

function matchesType(type: unknown, value: unknown): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "boolean":
			return typeof value === "boolean";
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		default:
			return true;
	}
}

/** 值是否符合 schema（只支持上面列出的关键字，其余关键字忽略）。 */
export function matchesSchema(schema: JsonSchema, value: unknown): boolean {
	return runTask(matching(schema, value, new Map()));
}

function* matching(schema: JsonSchema, value: unknown, texts: Map<unknown, string>): Task<boolean> {
	if (Array.isArray(schema.enum)) {
		// 值的文字只写一次，各个备选项共用。
		let text = texts.get(value);
		if (text === undefined) {
			text = show(value);
			texts.set(value, text);
		}
		if (!schema.enum.some((e) => show(e) === text)) return false;
	}
	if (Array.isArray(schema.anyOf)) {
		let some = false;
		for (const sub of schema.anyOf as JsonSchema[]) {
			if (yield matching(sub, value, texts)) {
				some = true;
				break;
			}
		}
		if (!some) return false;
	}
	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!types.some((t) => matchesType(t, value))) return false;
	}
	if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
		for (const item of value) {
			if (!(yield matching(schema.items as JsonSchema, item, texts))) return false;
		}
	}
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
		for (const name of (schema.required ?? []) as string[]) {
			if (!Object.hasOwn(record, name)) return false;
		}
		for (const [key, item] of Object.entries(record)) {
			const sub = Object.hasOwn(properties, key)
				? properties[key]
				: typeof schema.additionalProperties === "object"
					? (schema.additionalProperties as JsonSchema)
					: undefined;
			if (sub && !(yield matching(sub, item, texts))) return false;
		}
	}
	return true;
}

/** 必填但没有给出的输入。 */
export function missingInputs(io: Io, inputs: Record<string, unknown>): string[] {
	return (io.required ?? []).filter((name) => !Object.hasOwn(inputs, name));
}

/** 类型不符时的说明；相符时为 undefined。运行和预检的拒绝原因用它，写的值照原样写全。 */
export function typeProblem(io: Io, name: string, value: unknown): string | undefined {
	const parts = typeProblemParts(io, name, value, false);
	return parts === undefined ? undefined : messageText(parts);
}

const clippedDescriptions = new WeakMap<object, string>();

/** 警告里的 {@link describeSchema}：节点包声明的类型可以很长（备选值很多），和警告里别的写的值一样只留前面一段。 */
function clippedDescription(schema: JsonSchema): string {
	let text = clippedDescriptions.get(schema);
	if (text === undefined) {
		text = clipText(describeSchema(schema), VALUE_MAX_CHARS);
		clippedDescriptions.set(schema, text);
	}
	return text;
}

/** {@link typeProblem} 的各段：输入名、写的值各自一段。警告用它（`clip`：写的值太长时截断，和警告里别的名字一样）。 */
export function typeProblemParts(
	io: Io,
	name: string,
	value: unknown,
	clip = true,
): MessagePart[] | undefined {
	const schema = io.properties[name];
	if (!schema || matchesSchema(schema, value)) return undefined;
	const shown = show(value);
	return say`输入 ${named("input.name", name)} 应为 ${clip ? clippedDescription(schema) : describeSchema(schema)}，实际是 ${
		clip ? named("value", shown) : { field: "value" as const, text: shown }
	}`;
}

/**
 * 已解析的输入是否符合节点类型的输入 schema；返回问题列表（空表示通过）。
 * allowNull：always 节点引用缺失的输出解析为 null（docs/SEMANTICS.md §2.4），null 不算类型不符。
 * 没有在 schema 里声明的输入不在这里检查。
 */
export function inputProblems(
	io: Io,
	inputs: Record<string, unknown>,
	options: { allowNull?: boolean } = {},
): string[] {
	const problems = missingInputs(io, inputs).map((name) => `缺少必填输入 ${name}`);
	for (const [name, value] of Object.entries(inputs)) {
		if (value === null && options.allowNull) continue;
		const problem = typeProblem(io, name, value);
		if (problem) problems.push(problem);
	}
	return problems;
}

/**
 * 写错的输入名最像哪个已声明的输入：只差一两个字符（不区分大小写，相邻字符颠倒算一个），
 * 名字够长（8 个字符以上）时可以差两个；太短的名字、差得远的不猜。没有时为 undefined。
 */
export function similarInput(name: string, declared: readonly string[]): string | undefined {
	return closestName(name.toLowerCase(), declared, (candidate) => candidate.toLowerCase());
}

/** {@link similarInput} 的核心：`lowerOf` 给出候选的小写写法。 */
function closestName(
	lower: string,
	declared: readonly string[],
	lowerOf: (candidate: string) => string,
): string | undefined {
	return closestOf(
		lower,
		declared.length,
		(i) => declared[i] as string,
		(i) => lowerOf(declared[i] as string),
	);
}

/** 第 0 到 count − 1 个候选里最像 `lower` 的名字（差得一样近时取靠前的）。 */
function closestOf(
	lower: string,
	count: number,
	nameAt: (i: number) => string,
	lowerAt: (i: number) => string,
): string | undefined {
	let best: { at: number; distance: number } | undefined;
	for (let i = 0; i < count; i++) {
		const other = lowerAt(i);
		const allowed = Math.max(lower.length, other.length) >= 8 ? 2 : 1;
		const distance = editDistance(lower, other, allowed);
		if (distance > allowed || distance >= Math.min(lower.length, other.length)) continue;
		if (best === undefined || distance < best.distance) best = { at: i, distance };
	}
	return best === undefined ? undefined : nameAt(best.at);
}

/** 同一种长度的候选最多拿多少个和写错的名字比（再多的不比，只是少了一条「是不是想写」的猜测）。 */
const MAX_SUGGESTION_CANDIDATES = 256;

/** 声明的输入名（声明的先后）、它们的小写写法、按小写写法的长度分的组。 */
interface DeclaredNames {
	names: readonly string[];
	lowered: readonly string[];
	byLength: ReadonlyMap<number, readonly number[]>;
}

const declaredNames = new WeakMap<Io, DeclaredNames>();

function declaredNamesOf(io: Io): DeclaredNames {
	let known = declaredNames.get(io);
	if (!known) {
		const names = orderedInputs(io).map(([name]) => name);
		const lowered = names.map((name) => name.toLowerCase());
		const byLength = new Map<number, number[]>();
		lowered.forEach((name, i) => {
			const group = byLength.get(name.length);
			if (group) group.push(i);
			else byLength.set(name.length, [i]);
		});
		known = { names, lowered, byLength };
		declaredNames.set(io, known);
	}
	return known;
}

/**
 * 写错的输入名最像哪个声明了、节点上还没写的输入（规则同 {@link similarInput}）。只比长度相差不超过 2 的名字，
 * 每种长度最多比 {@link MAX_SUGGESTION_CANDIDATES} 个。
 */
function similarFreeInput(
	io: Io,
	written: Record<string, unknown>,
	input: string,
): string | undefined {
	const { names, lowered, byLength } = declaredNamesOf(io);
	const lower = input.toLowerCase();
	const eligible: number[] = [];
	for (let length = lower.length - 2; length <= lower.length + 2; length++) {
		let taken = 0;
		for (const i of byLength.get(length) ?? []) {
			if (Object.hasOwn(written, names[i] as string)) continue;
			eligible.push(i);
			if (++taken >= MAX_SUGGESTION_CANDIDATES) break;
		}
	}
	eligible.sort((x, y) => x - y);
	return closestOf(
		lower,
		eligible.length,
		(k) => names[eligible[k] as number] as string,
		(k) => lowered[eligible[k] as number] as string,
	);
}

/**
 * 节点类型是不是接收没有声明的输入：输入 schema 的 `additionalProperties` 是 true 或一个 schema（JSON Schema 的写法）。
 * `sfly build` 不接受 `**kwargs`，所以 SDK 生成的元信息里没有这种写法，不会误报；这是给手写的元信息留的口子。
 */
const acceptsAnyInput = (io: Io): boolean =>
	io.additionalProperties === true ||
	(typeof io.additionalProperties === "object" && io.additionalProperties !== null);

/** 节点上写了、但节点类型没有声明的输入名（按写入的顺序）；节点类型接收任意输入时没有。画布和静态检查共用。 */
export function undeclaredInputs(io: Io, inputs: Record<string, unknown>): string[] {
	if (acceptsAnyInput(io)) return [];
	return Object.keys(inputs).filter((name) => !Object.hasOwn(io.properties, name));
}

/**
 * 没有声明的输入的说明：写明是哪个输入、节点类型声明了哪些输入，能猜到时问是不是想写另一个。
 * `refresh` 是开发版本的提醒（{@link devRefreshHint}）：声明是 Agent 上次运行 `sfly dev` 时上报的，改了节点的参数而没有
 * 重新运行时是旧的；已发布的版本是空串。
 */
function undeclaredInputMessage(
	node: { node: string; inputs: Record<string, unknown> },
	label: readonly MessagePart[],
	io: Io,
	input: string,
	refresh: string,
): MessagePart[] {
	const ordered = orderedInputs(io);
	const head = say`节点 ${label} 的输入 ${named("input.name", input)} 没有声明：节点类型 ${named("package.node_type", node.node)}`;
	if (ordered.length === 0) return say`${head} 不接收任何输入；删掉这个输入${refresh}`;
	// 声明很多时只列前面的，写明一共几个。
	const shown = ordered.slice(0, DECLARED_LISTED_MAX).map(([name]) => [named("input.name", name)]);
	const listed = say`${head} 声明的输入有 ${joined(shown, "、")}${
		ordered.length > DECLARED_LISTED_MAX ? ` 等 ${ordered.length} 个` : ""
	}`;
	// 已经写了的输入不再建议（它们是对的）；声明的输入都已经写在节点上了，就只能删掉这个。
	const similar = similarFreeInput(io, node.inputs, input);
	let writtenDeclared = 0;
	for (const name of Object.keys(node.inputs))
		if (Object.hasOwn(io.properties, name)) writtenDeclared++;
	const advice =
		similar !== undefined
			? say`是不是想写 ${named("input.name", similar)}？`
			: writtenDeclared >= ordered.length
				? ["删掉这个输入"]
				: ["改成其中一个，或者删掉这个输入"];
	return say`${listed}；${advice}${refresh}`;
}

/** 名字短的在前，一样长的按字符比。 */
const byLengthThenText = (a: string, b: string): number =>
	a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

export interface InputWarning {
	code: "input_required" | "input_type_mismatch" | "input_not_declared";
	message: string;
	node_id: string;
	input: string;
}

/**
 * 输入的静态检查（保存时警告，触发时必须通过）：包节点的必填输入要填写；写的输入名要是节点类型声明过的
 * （没有声明的，执行器在运行时以 config_error 拒绝，`runner.py` 的 `_check_declared`）；常量要符合输入类型。
 * 含引用的值在派发时才知道类型，这里不检查类型，输入名照样检查；节点类型未知时跳过（包版本检查会指出）。
 * 三种问题级别相同：保存只警告（草稿可以先存着），触发前必须改好，运行时都是同一个 config_error。
 */
export function inputWarnings(
	doc: StoredOrchestrationDocument,
	catalog: PackageCatalog,
): InputWarning[] {
	const warnings: InputWarning[] = [];
	for (const node of doc.nodes) {
		if (node.kind !== "package") continue;
		const type = nodeTypeOf(doc, node, catalog);
		if (!type) continue;
		// 「运行状态」类型的输入由 run-state-references.ts 检查，说明里直接写出该填什么。
		const runState = inputSetOfType(type.inputs, "run_state");
		const owned = (name: string) => runState.has(name);
		// 必填的输入最多逐条列到上限。
		let required = 0;
		let lastRequired: object | undefined;
		const requiredNames = requiredInputsExceptType(type.inputs, "run_state");
		for (const [index, input] of requiredNames.entries()) {
			if (Object.hasOwn(node.inputs, input)) continue;
			if (++required > WARNING_GENERATION_LIMIT) break;
			warnings.push(
				described(
					{
						code: "input_required",

						node_id: node.id,
						input: clipText(input, NAME_MAX_CHARS),
					},
					say`节点 ${nodeNameParts(node)} 的必填输入 ${named("input.name", input)} 没有填写`,
				),
			);
			lastRequired = setFullName(warnings.at(-1) as object, input, {
				owner: requiredNames,
				index,
			});
		}
		if (lastRequired && required > WARNING_GENERATION_LIMIT) {
			// 没逐条生成的那些记在最后一条上。
			const all = requiredInputSet(type.inputs);
			let given = 0;
			for (const key of Object.keys(node.inputs)) if (all.has(key) && !owned(key)) given++;
			setMergedCount(lastRequired, requiredNames.length - given - WARNING_GENERATION_LIMIT + 1);
		}
		const undeclared = new Set(undeclaredInputs(type.inputs, node.inputs));
		// 没声明的输入多于逐条列的上限时，列哪些只看名字，和写的先后无关（库里取出来的文档里先后会变）。
		let listed: ReadonlySet<string> | undefined;
		if (undeclared.size > WARNING_GENERATION_LIMIT) {
			listed = new Set([...undeclared].sort(byLengthThenText).slice(0, WARNING_GENERATION_LIMIT));
		}
		let lastNotDeclared: object | undefined;
		for (const [input, value] of Object.entries(node.inputs)) {
			if (undeclared.has(input)) {
				if (listed && !listed.has(input)) continue;
				warnings.push(
					described(
						{
							code: "input_not_declared",

							node_id: node.id,
							input,
						},
						undeclaredInputMessage(
							node,
							nodeNameParts(node),
							type.inputs,
							input,
							devRefreshHint(doc, node, "参数"),
						),
					),
				);
				lastNotDeclared = warnings.at(-1);
				continue;
			}
			if (referencesIn(value).length > 0 || owned(input)) continue;
			const problem = typeProblemParts(type.inputs, input, value);
			if (!problem) continue;
			warnings.push(
				described(
					{
						code: "input_type_mismatch",

						node_id: node.id,
						input,
					},
					say`节点 ${nodeNameParts(node)} 的${problem}`,
				),
			);
		}
		// 没逐条列出的那些记在最后一条上。
		if (listed && lastNotDeclared)
			setMergedCount(lastNotDeclared, undeclared.size - WARNING_GENERATION_LIMIT + 1);
	}
	return warnings;
}
