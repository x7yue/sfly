import {
	DiagnosticBudget,
	type InputSizeSummary,
	jsonRangeBytes,
	jsonStringBytes,
	omittedInJson,
	scanJson,
	unmeasurableJson,
} from "@sfly/schema";
import {
	OUTPUT_PATH,
	PARAM_PATH,
	RUN_STATE_FIELD_HINT,
	RUN_STATE_FIELD_PATH,
	RUN_STATE_PATH,
	WHOLE_REFERENCE,
} from "./reference-syntax.js";

/**
 * 引用解析（docs/SEMANTICS.md §2）：派发前把节点输入里的 `${{ ... }}` 替换成实际值（控制面引擎调用）。
 *
 * - `${{ params.<name> }}`：本链的入口参数；
 * - `${{ nodes.<id>.outputs.<key> }}`：本链上排在前面的节点的输出；
 * - `${{ run.state }}`：这次运行此刻的状态（ADR 0031），只在包节点的输入里有；
 * - 整值引用（输入值恰好是一个引用）保持原类型；
 * - 内嵌引用只允许标量（字符串、数字、布尔、null），按字符串拼接；
 * - 对象和数组里的字符串同样解析；
 * - 解析出来的输入按大小记账，超过上限时抛 {@link InputsTooLargeError}。
 */

export interface ResolveScope {
	/** 本链的入口参数（已填充默认值）。 */
	params: Record<string, unknown>;
	/** 本链上当前节点之前的节点 ID → 输出；只能引用这里面的节点。 */
	earlierOutputs: ReadonlyMap<string, Record<string, unknown>>;
	/**
	 * always 节点（docs/SEMANTICS.md §2.4）：前面的节点可能失败或被跳过，缺失的输出解析为 null 而不是报错。
	 * 前面的节点都要放进 earlierOutputs（没有输出的放空对象）。
	 */
	missingAsNull?: boolean;
	/**
	 * 这次运行此刻的状态（`RunState`，包节点的输入引用 `run.state` 时由引擎在派发的事务里读出）。
	 * 没有时（异步任务节点的参数映射、等待节点，或节点的输入里没有 run.state）引用它是错误。
	 */
	runState?: unknown;
}

export class InvalidReferenceError extends Error {}

/** 一次解析里输入表达式的文字总长上限。 */
export const INPUT_TEMPLATE_MAX_CHARS = 1_048_576;

/** 输入太大：是输入表达式的文字（`template`），还是解析出来的输入（`resolved`）。 */
export type InputsTooLargeReason = "template" | "resolved";

/** 输入太大。已处理完的顶层输入的大小（最大的几个）随错误给出，不含任何值。 */
export class InputsTooLargeError extends InvalidReferenceError {
	readonly reason: InputsTooLargeReason;
	readonly limit: number;
	/** 已统计的顶层输入（最多三个，最大的在前）。 */
	inputs: InputSizeSummary[] = [];
	/** 已统计但没有列出的顶层输入个数。 */
	unlisted = 0;
	/** 还有顶层输入没有处理。 */
	more = false;

	constructor(reason: InputsTooLargeReason, limit: number) {
		super(reason === "template" ? "input expressions are too long" : "inputs are too large");
		this.reason = reason;
		this.limit = limit;
	}
}

/** 注入的分配探针：不注入时是它，没有开销。 */
const noAllocate = (_size: number): void => {};

export interface ResolveBudgetOptions {
	/** 输入表达式的文字总长上限，默认 {@link INPUT_TEMPLATE_MAX_CHARS}。 */
	templateLimit?: number;
	/** 每次分配之前、记账之后调用，参数是这次分配的个数或码元数。 */
	onAllocate?: (size: number) => void;
}

/**
 * 一份解析预算：按解析之后的输入写成 JSON 的字节数记账，可以被多次 {@link resolveInputs} 共用。
 * 超过上限时抛 {@link InputsTooLargeError}；失败之后 `used` 等于 `limit`，同一份预算再解析同样抛。
 */
export class ResolveBudget {
	readonly limit: number;
	readonly templateLimit: number;
	/** 已记账的字节数。 */
	used = 0;
	/** 访问过的值和键的个数。 */
	visited = 0;
	/** 量字符串读过的码元数。 */
	measured = 0;
	/** 当前这次解析里输入表达式的文字长度（每次解析从 0 开始）。 */
	templateChars = 0;
	exhausted = false;
	onAllocate: (size: number) => void;

	constructor(limit: number, options: ResolveBudgetOptions = {}) {
		this.limit = limit;
		this.templateLimit = options.templateLimit ?? INPUT_TEMPLATE_MAX_CHARS;
		this.onAllocate = options.onAllocate ?? noAllocate;
	}

	get remaining(): number {
		return this.limit - this.used;
	}

	/** 记 `bytes` 字节；放不下时不记，抛 {@link InputsTooLargeError}。 */
	charge(bytes: number): void {
		if (bytes > this.limit - this.used) throw this.overflow();
		this.used += bytes;
	}

	/** `used` 记成 `limit`，返回要抛的错误。 */
	overflow(reason: InputsTooLargeReason = "resolved"): InputsTooLargeError {
		this.used = this.limit;
		this.exhausted = true;
		return new InputsTooLargeError(reason, reason === "template" ? this.templateLimit : this.limit);
	}

	/** 先判断再累加：处理这段文字之前，总长不能超过上限。 */
	templateText(length: number): void {
		if (length > this.templateLimit - this.templateChars) throw this.overflow("template");
		this.templateChars += length;
	}
}

function lookup(path: string, scope: ResolveScope): unknown {
	const param = PARAM_PATH.exec(path);
	if (param) {
		const name = param[1] as string;
		if (!Object.hasOwn(scope.params, name)) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: params.${name} is not declared by the chain entry`,
			);
		}
		return scope.params[name];
	}
	if (RUN_STATE_PATH.test(path)) {
		if (scope.runState === undefined) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: run.state can only be used in the inputs of a package node`,
			);
		}
		return scope.runState;
	}
	const output = OUTPUT_PATH.exec(path);
	if (output) {
		const [, nodeId, key] = output as unknown as [string, string, string];
		const outputs = scope.earlierOutputs.get(nodeId);
		if (!outputs) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: nodes.${nodeId} is not an earlier node on this chain`,
			);
		}
		if (!Object.hasOwn(outputs, key)) {
			if (scope.missingAsNull) return null;
			throw new InvalidReferenceError(
				`\${{ ${path} }}: output '${key}' of nodes.${nodeId} is missing`,
			);
		}
		return outputs[key];
	}
	throw new InvalidReferenceError(
		`\${{ ${path} }}: invalid reference, expected params.<name>, nodes.<id>.outputs.<key> or run.state${
			RUN_STATE_FIELD_PATH.test(path) ? `；${RUN_STATE_FIELD_HINT}` : ""
		}`,
	);
}

/**
 * 整值引用：值恰好是一个引用（`${{ a }}`，解析后保持原类型）时返回引用的路径，否则 undefined。两段引用夹着文字
 * （`${{ a }}-${{ b }}`）不是整值引用，按字符串拼接。解析和其他要分辨整值引用的地方都用它，不各自配正则。
 */
export function wholeReference(value: string): string | undefined {
	const path = WHOLE_REFERENCE.exec(value)?.[1];
	return path === undefined || path.includes("}}") ? undefined : path;
}

/** 一个引用在文字里的位置（`end` 不含）和路径。 */
interface Reference {
	start: number;
	end: number;
	path: string;
}

/** 逐个找引用时的位置记录：同一段文字的一遍扫描共用，整遍线性。 */
interface ScanCursor {
	/** 最近一次找到的 `}}` 的位置；`-1` 是还没找，`-2` 是之后没有了。 */
	close: number;
	/** `close` 之前最后一个非空白字符的位置。 */
	last: number;
	/** 已经查过换行的位置之前，最后一个换行的位置。 */
	lineBreak: number;
	scanned: number;
}

const newCursor = (): ScanCursor => ({ close: -1, last: -1, lineBreak: -1, scanned: 0 });

const isLineBreak = (code: number): boolean =>
	code === 10 || code === 13 || code === 0x2028 || code === 0x2029;

/** 和正则 `\s` 一致的空白。 */
const isSpace = (code: number): boolean =>
	code === 32 ||
	(code >= 9 && code <= 13) ||
	code === 0xa0 ||
	code === 0x1680 ||
	(code >= 0x2000 && code <= 0x200a) ||
	code === 0x2028 ||
	code === 0x2029 ||
	code === 0x202f ||
	code === 0x205f ||
	code === 0x3000 ||
	code === 0xfeff;

/**
 * 从 `from` 起找下一个引用，结果和 `REFERENCE` 正则一致：`${{`、空白、不含换行的路径、空白、第一个 `}}`。
 * 线性：`}}` 的位置、末尾的空白和换行的位置都只往前走一遍。
 */
function nextReference(text: string, from: number, cursor: ScanCursor): Reference | undefined {
	let start = from;
	for (;;) {
		start = text.indexOf("${{", start);
		if (start < 0 || cursor.close === -2) return undefined;
		const open = start + 3;
		if (cursor.close < open) {
			const close = text.indexOf("}}", open);
			if (close < 0) {
				cursor.close = -2;
				return undefined;
			}
			cursor.close = close;
			let last = close - 1;
			while (last >= 0 && isSpace(text.charCodeAt(last))) last--;
			cursor.last = last;
			for (; cursor.scanned <= last; cursor.scanned++) {
				if (isLineBreak(text.charCodeAt(cursor.scanned))) cursor.lineBreak = cursor.scanned;
			}
		}
		let first = open;
		while (first < cursor.close && isSpace(text.charCodeAt(first))) first++;
		if (first > cursor.last) return { start, end: cursor.close + 2, path: "" };
		if (cursor.lineBreak < first) {
			return { start, end: cursor.close + 2, path: text.slice(first, cursor.last + 1) };
		}
		start++;
	}
}

/**
 * 一个标量写成 JSON 之后的字节数（数组里的元素；对象里写成 `undefined`、函数、symbol 的属性整个省略，不会到这里）。
 * `undefined`、函数、symbol 在数组里写成 `null`。
 */
function scalarBytes(value: unknown): number {
	if (value === null || omittedInJson(value)) return 4;
	if (typeof value === "boolean") return value ? 4 : 5;
	return Number.isFinite(value) ? String(value).length : 4;
}

/** 整值引用解出来的值写成 JSON 之后的字节数；放不下剩余额度时返回比额度大的数。 */
function valueBytes(budget: ResolveBudget, value: unknown): number {
	const scan = new DiagnosticBudget(budget.remaining);
	const size = scanJson(value, scan);
	budget.visited += scan.nodes;
	budget.measured += scan.unitsRead;
	return size.complete ? size.bytes : budget.remaining + 1;
}

/** 内嵌引用的字符串量出来的大小。 */
interface EmbeddedSize {
	bytes: number;
	units: number;
}

/** 引用解出来的值要拼进字符串：只能是标量。 */
function embeddedPiece(path: string, scope: ResolveScope): string {
	const resolved = lookup(path, scope);
	if (resolved !== null && typeof resolved === "object") {
		throw new InvalidReferenceError(
			`\${{ ${path} }}: embedded references must resolve to a scalar, got ${Array.isArray(resolved) ? "array" : "object"}`,
		);
	}
	return String(resolved);
}

/**
 * 内嵌引用的字符串写成 JSON 之后的大小：每个片段（引用之间的文字、每个引用解出的值）单独量，再加两个引号。
 * 只量：不记账、不分配，累计超过剩余额度就停。
 */
function measureEmbedded(
	budget: ResolveBudget,
	text: string,
	scope: ResolveScope,
	first: Reference,
	cursor: ScanCursor,
): EmbeddedSize {
	let bytes = 2;
	let units = 0;
	let at = 0;
	const add = (value: string, from: number, to: number): void => {
		const counted = jsonRangeBytes(value, from, to, budget.remaining - bytes);
		budget.measured += counted.units;
		if (!counted.complete) throw budget.overflow();
		bytes += counted.bytes;
		units += to - from;
	};
	for (let ref: Reference | undefined = first; ref !== undefined; ) {
		budget.visited++;
		add(text, at, ref.start);
		const piece = embeddedPiece(ref.path, scope);
		add(piece, 0, piece.length);
		at = ref.end;
		ref = nextReference(text, at, cursor);
	}
	add(text, at, text.length);
	return { bytes, units };
}

/** 内嵌引用的字符串：记账、探针之后才拼接。 */
function joinFragments(
	budget: ResolveBudget,
	text: string,
	scope: ResolveScope,
	size: EmbeddedSize,
): string {
	budget.charge(size.bytes);
	budget.onAllocate(size.units);
	const fragments: string[] = [];
	const cursor = newCursor();
	let at = 0;
	for (let ref = nextReference(text, 0, cursor); ref !== undefined; ) {
		if (ref.start > at) fragments.push(text.slice(at, ref.start));
		const piece = embeddedPiece(ref.path, scope);
		if (piece.length > 0) fragments.push(piece);
		at = ref.end;
		ref = nextReference(text, at, cursor);
	}
	if (at < text.length) fragments.push(text.slice(at));
	return fragments.join("");
}

/** 标量、普通字符串、整值引用：量出大小、记一次账；内嵌引用的字符串交给 {@link joinFragments}。 */
function resolveLeaf(budget: ResolveBudget, value: unknown, scope: ResolveScope): unknown {
	let result = value;
	let bytes: number;
	if (typeof value === "string") {
		budget.templateText(value.length);
		const cursor = newCursor();
		const first = nextReference(value, 0, cursor);
		if (first === undefined) {
			const counted = jsonStringBytes(value, budget.remaining);
			budget.measured += counted.units;
			bytes = counted.bytes;
		} else if (first.start === 0 && first.end === value.length) {
			result = lookup(first.path, scope);
			bytes = valueBytes(budget, result);
		} else {
			return joinFragments(
				budget,
				value,
				scope,
				measureEmbedded(budget, value, scope, first, cursor),
			);
		}
	} else {
		if (unmeasurableJson(value)) throw budget.overflow();
		bytes = scalarBytes(value);
	}
	budget.charge(bytes);
	return result;
}

/** 容器框架的大小：括号、逗号，对象再加每个键和冒号。 */
interface ContainerSize {
	bytes: number;
	count: number;
}

/** 数组、对象的框架写成 JSON 之后的大小。只量：不记账、不分配，累计超过剩余额度就停。 */
function measureContainer(budget: ResolveBudget, source: object): ContainerSize {
	if (unmeasurableJson(source)) throw budget.overflow();
	if (Array.isArray(source)) {
		const count = source.length;
		const bytes = count === 0 ? 2 : count + 1;
		if (bytes > budget.remaining) throw budget.overflow();
		return { bytes, count };
	}
	let bytes = 2;
	let count = 0;
	for (const key in source) {
		if (!Object.hasOwn(source, key)) continue;
		budget.visited++;
		// 值是 undefined、函数、symbol 的属性写成 JSON 时整个省略：键、冒号、逗号都不算。
		if (omittedInJson((source as Record<string, unknown>)[key])) continue;
		budget.templateText(key.length);
		const counted = jsonStringBytes(key, budget.remaining - bytes - 2);
		budget.measured += counted.units;
		if (!counted.complete) throw budget.overflow();
		bytes += counted.bytes + 1 + (count > 0 ? 1 : 0);
		count++;
		if (bytes > budget.remaining) throw budget.overflow();
	}
	return { bytes, count };
}

/** 正在复制的一个容器。 */
interface Frame {
	source: unknown;
	target: unknown[] | Record<string, unknown>;
	/** 对象的键；数组是 undefined。 */
	keys: string[] | undefined;
	count: number;
	index: number;
	/** 这个容器记账之前的 `used`。 */
	startUsed: number;
	/** 它在上一层里的下标。 */
	slot: number;
	/** 只有最外层：已处理完的顶层输入里最大的几个。 */
	top: TopInputs | undefined;
}

const LISTED_INPUTS = 3;

/** 已处理完的顶层输入里最大的几个，固定大小。 */
class TopInputs {
	readonly listed: InputSizeSummary[] = [];
	done = 0;

	offer(name: string, bytes: number): void {
		this.done++;
		if (this.listed.length === LISTED_INPUTS) {
			const smallest = this.listed[LISTED_INPUTS - 1] as InputSizeSummary;
			if (smallest.bytes >= bytes) return;
			this.listed[LISTED_INPUTS - 1] = { name, bytes, exact: true };
		} else {
			this.listed[this.listed.length] = { name, bytes, exact: true };
		}
		for (let i = this.listed.length - 1; i > 0; i--) {
			const above = this.listed[i - 1] as InputSizeSummary;
			const here = this.listed[i] as InputSizeSummary;
			if (above.bytes >= here.bytes) break;
			this.listed[i - 1] = here;
			this.listed[i] = above;
		}
	}
}

/** 复制一个容器：记账、探针之后才分配，并把它的帧放上栈。返回新容器。 */
function copyContainer(
	budget: ResolveBudget,
	source: object,
	size: ContainerSize,
	stack: Frame[],
	slot: number,
): unknown[] | Record<string, unknown> {
	const startUsed = budget.used;
	budget.charge(size.bytes);
	budget.onAllocate(size.count);
	const array = Array.isArray(source);
	const keys = array
		? undefined
		: Object.keys(source).filter((key) => !omittedInJson((source as Record<string, unknown>)[key]));
	const target: unknown[] | Record<string, unknown> = array ? new Array(size.count) : {};
	const top = stack.length === 0 && !array ? new TopInputs() : undefined;
	stack.push({ source, target, keys, count: size.count, index: 0, startUsed, slot, top });
	return target;
}

function store(frame: Frame, index: number, value: unknown): void {
	const key = frame.keys?.[index];
	if (key === undefined) (frame.target as unknown[])[index] = value;
	else if (key === "__proto__") {
		Object.defineProperty(frame.target, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	} else (frame.target as Record<string, unknown>)[key] = value;
}

function enter(
	budget: ResolveBudget,
	value: unknown,
	scope: ResolveScope,
	stack: Frame[],
	slot: number,
): unknown {
	budget.visited++;
	if (value !== null && typeof value === "object") {
		return copyContainer(budget, value, measureContainer(budget, value), stack, slot);
	}
	return resolveLeaf(budget, value, scope);
}

/** 最外层输入超限时，给错误补上已处理完的顶层输入的大小。 */
function describe(error: InputsTooLargeError, root: Frame | undefined, partial: number): void {
	const top = root?.top;
	if (top === undefined || root === undefined || error.reason !== "resolved") return;
	error.inputs = top.listed;
	const failing = root.keys?.[root.index - 1];
	if (failing !== undefined && root.index - 1 >= top.done) {
		error.inputs[error.inputs.length] = { name: failing, bytes: partial, exact: false };
	}
	error.unlisted = Math.max(0, top.done - top.listed.length);
	error.more = root.index < root.count;
}

/**
 * 解析一个节点的全部输入；引用无效时抛出 InvalidReferenceError（任务以 config_error 失败），
 * 超过上限时抛出它的子类 {@link InputsTooLargeError}。
 */
export function resolveInputs(
	inputs: Record<string, unknown>,
	scope: ResolveScope,
	budget: ResolveBudget,
): Record<string, unknown> {
	budget.templateChars = 0;
	if (budget.exhausted) throw budget.overflow();
	const stack: Frame[] = [];
	let root: Frame | undefined;
	let rootStart = budget.used;
	try {
		const result = enter(budget, inputs, scope, stack, 0);
		root = stack[0];
		while (stack.length > 0) {
			const frame = stack[stack.length - 1] as Frame;
			if (frame.index >= frame.count) {
				stack.pop();
				const parent = stack[stack.length - 1];
				if (parent?.top !== undefined) {
					parent.top.offer(parent.keys?.[frame.slot] as string, budget.used - frame.startUsed);
				}
				continue;
			}
			const index = frame.index++;
			const key = frame.keys?.[index];
			const child =
				key === undefined
					? (frame.source as unknown[])[index]
					: (frame.source as Record<string, unknown>)[key];
			if (frame.top !== undefined) rootStart = budget.used;
			const resolved = enter(budget, child, scope, stack, index);
			store(frame, index, resolved);
			if (frame.top !== undefined && stack[stack.length - 1] === frame) {
				frame.top.offer(key as string, budget.used - rootStart);
			}
		}
		return result as Record<string, unknown>;
	} catch (error) {
		if (error instanceof InputsTooLargeError) {
			describe(error, root, budget.limit - rootStart);
		}
		throw error;
	}
}
