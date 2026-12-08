import { randomBytes } from "node:crypto";
import {
	InvalidReferenceError,
	nodeNameWithId,
	type ResolveBudget,
	resolveInputs,
} from "@sfly/orchestration";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
import { type SecretSet, secretParamValues, secretSetOf } from "../logs/secrets.js";
import { chainsOnDispatchCycle } from "./dispatch-cycles.js";

/** 一条链和触发时就能知道的它的入口参数。 */
export interface KnownParams {
	chain: ChainPlan;
	/** 知道值的参数（不知道的不在里面，引用它们的值解析不出来，跳过）。 */
	params: Record<string, unknown>;
	/** 这条链上的值取自哪里（写进问题的说明）。 */
	source: string;
}

/** 测试用：{@link knownParams} 做了多少事。 */
export interface KnownMeter {
	/** 处理过的（链上的节点）个数。 */
	visits: number;
	/** 测试用：处理过的键的总长度。 */
	keyChars?: number;
}

/** 一次最多算多少个链的入口参数；超过的不再往下算。 */
export const KNOWN_CHAINS_MAX = 5000;

/**
 * 触发时就能知道入口参数的链：主链的入口参数是触发时给的；子流程的入口参数是调度它的异步任务节点按参数映射传入的，
 * 映射的值是常量或只引用了那条链的入口参数时就知道（没有映射的取默认值），引用了前面节点的输出的不知道。
 * 一个子流程被几个异步任务节点调度时各算一次；子流程（间接）调度自己时只算到第一次。
 * 最多算 {@link KNOWN_CHAINS_MAX} 条。
 */
export function knownParams(
	plan: RunPlan,
	params: Record<string, unknown>,
	budget: ResolveBudget,
	meter?: KnownMeter,
): KnownParams[] {
	const found: KnownParams[] = [];
	// 逐个子流程处理（`nesting_too_deep` 只是警告，不限制层数）。
	// `path` 是现在这条路上的子流程（进入时加、退出时删）；先序、一个子流程被几个异步任务节点调度时的顺序都不变。
	const path = new Set([plan.main.entry.id]);
	const pathSum = new PathSum();
	pathSum.add(plan.main.entry.id);
	const root: KnownParams = { chain: plan.main, params, source: "取自入口参数" };
	found.push(root);
	const stack: { known: KnownParams; at: number }[] = [{ known: root, at: 0 }];
	const seen = new Set<string>();
	let onCycle: ReadonlySet<string> | undefined;
	for (let top = stack[stack.length - 1]; top; top = stack[stack.length - 1]) {
		const node = top.known.chain.nodes[top.at++];
		if (node === undefined) {
			path.delete(top.known.chain.entry.id);
			pathSum.remove(top.known.chain.entry.id);
			stack.pop();
			continue;
		}
		if (meter) meter.visits++;
		if (node.kind !== "async") continue;
		const subflow = plan.chains.get(plan.dispatch.get(node.id) ?? "");
		if (!subflow || path.has(subflow.entry.id)) continue;
		// 按条目收集、一次建出对象（#917）：升级前保存的版本里可能有叫 `__proto__` 的参数。
		// 没有映射的参数取的默认值，同一个节点上每次一样，不用再看。
		const entries: [string, unknown][] = [];
		const pieces: string[] = [];
		let keyable = true;
		for (const decl of subflow.entry.params) {
			if (Object.hasOwn(node.params, decl.name)) {
				const value = resolved(node.params[decl.name], top.known.params, budget);
				if (value === undefined) {
					pieces.push("u");
				} else {
					entries.push([decl.name, value]);
					const text = textOf(value);
					if (text === undefined) keyable = false;
					else pieces.push(text);
				}
			} else {
				entries.push([decl.name, decl.default ?? null]);
				pieces.push("d");
			}
		}
		const next: KnownParams = {
			chain: subflow,
			params: Object.fromEntries(entries),
			source: `取自子流程的参数，由异步任务节点 ${nodeNameWithId(node)} 传入`,
		};
		// 同一个节点、同样的值：往下走出来的和第一次完全一样（不在环上的子流程不受现在这条路的影响），不再算。
		onCycle ??= chainsOnDispatchCycle(plan);
		if (keyable) {
			const key = `${node.id}\u0000${pieces.join("\u0001")}${onCycle.has(subflow.entry.id) ? `\u0000${pathSum.a}.${pathSum.b}` : ""}`;
			if (meter) meter.keyChars = (meter.keyChars ?? 0) + key.length;
			if (seen.has(key)) continue;
			seen.add(key);
		}
		if (found.length >= KNOWN_CHAINS_MAX) break;
		found.push(next);
		path.add(subflow.entry.id);
		pathSum.add(subflow.entry.id);
		stack.push({ known: next, at: 0 });
	}
	return found;
}

/**
 * 现在这条路上有哪些子流程的标记，判重的键里用；键的长度和路的长短无关。
 */
class PathSum {
	a = 0;
	b = 0;
	readonly #values = new Map<string, [number, number]>();

	#of(id: string): [number, number] {
		let value = this.#values.get(id);
		if (!value) {
			const bytes = randomBytes(8);
			value = [bytes.readUInt32LE(0), bytes.readUInt32LE(4)];
			this.#values.set(id, value);
		}
		return value;
	}

	add(id: string): void {
		const [a, b] = this.#of(id);
		this.a = (this.a + a) >>> 0;
		this.b = (this.b + b) >>> 0;
	}

	remove(id: string): void {
		const [a, b] = this.#of(id);
		this.a = (this.a - a) >>> 0;
		this.b = (this.b - b) >>> 0;
	}
}

/** 值的文字形式；写不出来时 undefined。 */
function textOf(value: unknown): string | undefined {
	try {
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}

/** 只用入口参数 `params` 解析一个值；引用了前面节点的输出、或不知道值的参数时为 undefined。 */
export function resolved(
	value: unknown,
	params: Record<string, unknown>,
	budget: ResolveBudget,
): unknown {
	try {
		return resolveInputs({ value }, { params, earlierOutputs: new Map() }, budget).value;
	} catch (error) {
		if (error instanceof InvalidReferenceError) return undefined;
		throw error;
	}
}

/**
 * 这次触发里 secret 参数的值要打码的东西：每条链的入口里声明为 secret 的参数，包括触发请求里调用方自己给的值。
 * 和读取运行、写日志用的是同一份（logs/secrets.ts 的 `secretSetOf`：对象、数组、多行和 JSON 转义的写法只在那里处理）。
 * secret 属性按值传播，经参数映射传进子流程的值即使子流程里没有声明 secret，也是 secret 值。
 * 触发时问题的说明里要写出值的地方都经它打码（`SecretSet.mask`，preflight.ts、param-input-type.ts）：
 * 值是引用解析出来的，可能夹在别的文字里（`前缀-${{ params.x }}`）、放在对象里，所以按子串打码，不只比较整个值。
 */
export function secretTexts(chains: readonly KnownParams[]): SecretSet {
	return secretSetOf(
		chains.flatMap(({ chain, params }) => secretParamValues(chain.entry.params, params)),
	);
}
