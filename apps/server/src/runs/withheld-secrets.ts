// 会话令牌触发、会话没勾选「联调时可以使用项目密钥」的运行不解析 secret 参数（#497，ADR 0029「助手会话」）：场景版本里内嵌的值
// （入口和子流程入口的默认值、异步任务节点传给子流程 secret 参数的值，除非整个值就是一个引用）和运行预设里对项目密钥的引用
// 都当作没有提供，只用触发请求里给的值。
// 「不解析」只在这里定义：触发准入、预检、加密副本和引擎都用 {@link planFor} 给出的计划和 {@link triggerInputs} 给出的预设值。
import { nodeNameWithId, referencesIn, wholeReference } from "@sfly/orchestration";
import type { ParamDeclaration, StoredNode } from "@sfly/schema";
import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { sessions } from "../db/schema.js";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
import {
	declaredParams,
	type PresetProblem,
	presetProblems,
	presetRefs,
	type StoredPreset,
} from "../presets/preset-validity.js";
import { type PresetRow, secretDeclaredNames } from "../presets/preset-view.js";

export const SECRETS_WITHHELD = "secret_params_withheld";

/** 预检里给会话看的警告的错误码（{@link withheldWarnings}）。 */
export const SECRET_PARAM_WITHHELD = "secret_param_withheld";

/** 派发时报类型不符、输入取自不解析的 secret 参数时，错误信息里写明的原因。 */
export const WITHHELD_REASON = "会话触发的运行不解析 secret 参数";

const HOW_TO_ALLOW = "在触发请求里给它值，或者请发起人在会话页勾选「联调时可以使用项目密钥」";

/** 经这个会话触发的运行要不要不解析 secret 参数：会话没勾选「联调时可以使用项目密钥」时要；不是会话（人触发）时不要。 */
export async function withholdsSecrets(db: Db | Tx, sessionId: string | null): Promise<boolean> {
	if (sessionId === null) return false;
	const [session] = await db
		.select({ allowed: sessions.useProjectSecrets })
		.from(sessions)
		.where(eq(sessions.id, sessionId));
	return session?.allowed !== true;
}

/**
 * 这次运行用的计划：不解析 secret 参数时是 {@link withheldPlan}，否则就是 `plan`。
 * 引擎、触发准入（参数检查、加密副本）和预检都经这里，不各自去掉默认值和常量。
 */
export function planFor(plan: RunPlan, withheld: boolean): RunPlan {
	return withheld ? withheldPlan(plan) : plan;
}

/**
 * 不解析 secret 参数的计划：每条链入口的 secret 参数去掉默认值，异步任务节点传给子流程 secret 参数的值只在整个值就是一个引用时保留
 * （{@link isWholeReference}）。返回新的对象，按版本缓存的原计划不变；主链在 `chains` 里也是同一个对象。
 */
function withheldPlan(plan: RunPlan): RunPlan {
	const converted = new Map<ChainPlan, ChainPlan>();
	// 每个子流程的 secret 参数名。
	const secretNames = new Map<ChainPlan, ReadonlySet<string>>();
	const secretsOf = (sub: ChainPlan): ReadonlySet<string> => {
		let names = secretNames.get(sub);
		if (!names) {
			names = secretDeclaredNames(sub.entry.params);
			secretNames.set(sub, names);
		}
		return names;
	};
	const convert = (chain: ChainPlan): ChainPlan => {
		const known = converted.get(chain);
		if (known) return known;
		const next: ChainPlan = {
			entry: {
				...chain.entry,
				params: withoutSecretDefaults(chain.entry.params),
			} as ChainPlan["entry"],
			nodes: chain.nodes.map((node) => {
				if (node.kind !== "async") return node;
				const sub = plan.chains.get(plan.dispatch.get(node.id) ?? "");
				return sub
					? { ...node, params: withoutSecretConstants(node.params, secretsOf(sub)) }
					: node;
			}),
		};
		converted.set(chain, next);
		return next;
	};
	return {
		main: convert(plan.main),
		chains: new Map([...plan.chains].map(([id, chain]) => [id, convert(chain)])),
		dispatch: plan.dispatch,
	};
}

/**
 * 传给子流程 secret 参数的值保留不保留：整个值就是一个引用（解析器的判断，{@link wholeReference}）才保留。
 * 其余一律当作常量（没有提供）：常量、引用和文字拼在一起的字符串、含引用的对象和数组都是。不逐层去找值里哪部分是引用：
 * 那样节点收到的是被悄悄改了形状的值，比收到 null 更难查（#497 里写了这个决定）。
 */
const isWholeReference = (value: unknown): boolean =>
	typeof value === "string" && wholeReference(value) !== undefined;

/** 声明里去掉 secret 参数的默认值（和默认值引用的项目密钥，#503）。 */
function withoutSecretDefaults(declarations: ParamDeclaration[]): ParamDeclaration[] {
	return declarations.map((d) => {
		if (!d.secret || (d.default === undefined && d.secret_ref === undefined)) return d;
		const { default: _, secret_ref: __, ...rest } = d;
		return rest;
	});
}

/**
 * 这次触发用的一个运行预设（{@link triggerInputs}）。`stored` 是预设里这次用到的部分（不解析时去掉了引用和现在声明为 secret 的值），
 * 不含 secret 的原值，预设视图从它得出；`values` 是这次实际用的值：`stored` 的普通值加上引用的密钥解出来的值，只给检查和填参数用，
 * 不能进任何响应。
 */
export interface TriggerPreset {
	id: string;
	name: string;
	stored: StoredPreset;
	/** 对照这次的计划，预设失效的原因（{@link presetProblems}，按 `stored` 算）；空表示能用。 */
	problems: PresetProblem[];
	values: Record<string, unknown>;
	/** 按 secret 对待的参数名：这次用到的引用。 */
	secrets: ReadonlySet<string>;
	/** 引用的密钥项目里已经没有了的（解不出值，不在 `values` 里）。 */
	missing: { param: string; secret: string }[];
}

/** 这次触发实际用的东西（{@link triggerInputs}）。 */
export interface TriggerInputs {
	/** 这次运行用的计划（{@link planFor}）。 */
	plan: RunPlan;
	presets: TriggerPreset[];
	/**
	 * 不解析拿掉了什么，按版本的原计划看（拿掉之后的计划里已经看不出来）：`problems` 是子流程入口只由默认值或常量提供的必填 secret 参数，
	 * 怎么触发都被拒（{@link withheldSubflowProblems}）；`warnings` 是给会话看的警告（{@link withheldWarnings}）。不解析时才有。
	 * 主链入口的必填 secret 参数缺不缺要看触发请求，触发时另查（{@link withheldMainProblems}）。
	 */
	withheld: { problems: string[]; warnings: string[] };
}

/**
 * 这些预设这次要解密的密钥名：不解析 secret 参数时一个都不要（引用都当作没有提供）。调用方用它从项目密钥取值，交给 {@link triggerInputs}。
 */
export function presetSecretsToResolve(
	presets: readonly Pick<PresetRow, "secretRefs">[],
	withheld: boolean,
): string[] {
	if (withheld) return [];
	return [...new Set(presets.flatMap((preset) => Object.values(presetRefs(preset))))];
}

/**
 * 这次触发实际用的东西：计划、预设这次用到的部分和实际的值、不解析拿掉了什么。触发准入（一个预设）先算它再判断；预检（场景的全部预设）
 * 调同一个函数，只把结果展示出来：大小检查、短值警告、预设能不能用、不解析的阻断和警告都只看它，不另外推。`plan` 是版本的原计划；
 * `secretValues` 是 {@link presetSecretsToResolve} 列出的密钥解出来的值（项目里没有的不在里面）。
 */
export function triggerInputs(
	plan: RunPlan,
	presets: readonly Pick<PresetRow, "id" | "name" | "values" | "secretRefs">[],
	withheld: boolean,
	secretValues: ReadonlyMap<string, unknown>,
): TriggerInputs {
	const effective = planFor(plan, withheld);
	const declarations = declaredParams(effective.main.entry.params);
	// 声明按名字、按 secret 与否整理，每个预设只看自己的值。
	const secretDeclared = secretDeclaredNames(effective.main.entry.params);
	return {
		plan: effective,
		presets: presets.map((preset) => {
			const stored = presetUsed(preset, secretDeclared, withheld);
			const refs = Object.entries(presetRefs(stored));
			const resolved = refs.filter(([, secret]) => secretValues.has(secret));
			return {
				id: preset.id,
				name: preset.name,
				stored,
				problems: presetProblems(stored, declarations),
				values: {
					...stored.values,
					...Object.fromEntries(
						resolved.map(([param, secret]) => [param, secretValues.get(secret)]),
					),
				},
				secrets: new Set(refs.map(([param]) => param)),
				missing: refs
					.filter(([, secret]) => !secretValues.has(secret))
					.map(([param, secret]) => ({ param, secret })),
			};
		}),
		withheld: withheld
			? { problems: withheldSubflowProblems(plan), warnings: withheldWarnings(plan) }
			: { problems: [], warnings: [] },
	};
}

/**
 * 这次触发用这个预设时用到的部分：不解析 secret 参数时去掉预设里按 secret 对待的（引用，和现在声明为 secret
 * 的参数上存的普通值），否则原样。触发准入和预检都经 {@link triggerInputs} 用它，预设能不能用、固定哪些参数、大小和短值警告都按它算。
 */
function presetUsed(
	preset: StoredPreset,
	secretDeclared: ReadonlySet<string>,
	withheld: boolean,
): StoredPreset {
	const refs = presetRefs(preset);
	if (!withheld) return { values: preset.values, secretRefs: refs };
	return {
		values: Object.fromEntries(
			Object.entries(preset.values).filter(
				([name]) => !secretDeclared.has(name) && !Object.hasOwn(refs, name),
			),
		),
		secretRefs: {},
	};
}

/** 异步任务节点传给子流程的值里，传给 secret 参数的只在整个值就是一个引用时保留（{@link isWholeReference}），其余去掉。 */
function withoutSecretConstants(
	mapping: Record<string, unknown>,
	secrets: ReadonlySet<string>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(mapping).filter(
			([name, value]) => !secrets.has(name) || isWholeReference(value),
		),
	);
}

/**
 * 不解析时主链入口缺了的必填 secret 参数，每个一句说明：请求里没给（`provided` 是套用预设之后的值，预设里按 secret 对待的值已经去掉）。
 * 子流程入口的在 {@link TriggerInputs} 的 `withheld.problems` 里。
 */
export function withheldMainProblems(
	declarations: readonly ParamDeclaration[],
	provided: Record<string, unknown>,
): string[] {
	return (
		declarations
			// 只认自有的键（#917）：没给的 `toString` 这类参数名会读到原型上的函数，当成给了值。
			.filter(
				(d) =>
					d.secret &&
					d.required &&
					((Object.hasOwn(provided, d.name) ? provided[d.name] : null) ?? null) === null,
			)
			.map(
				(d) =>
					`参数 ${d.name} 是 secret 参数，${WITHHELD_REASON}（场景里的默认值、运行预设里的值都不用）：${HOW_TO_ALLOW}`,
			)
	);
}

/** 子流程入口的必填 secret 参数只由默认值或常量提供：不解析之后一定缺，触发请求里给什么都补不上。`plan` 是原计划。 */
function withheldSubflowProblems(plan: RunPlan): string[] {
	return fixedSubflowSecrets(plan)
		.filter(({ param }) => param.required)
		.map(
			({ subflow, param, source }) =>
				`子流程 ${subflow} 的 secret 参数 ${param.name} 由${source}提供，${WITHHELD_REASON}：改成整值引用（整个值就是一个引用）、经入口参数传进去并在触发请求里给值，或者请发起人在会话页勾选「联调时可以使用项目密钥」`,
		);
}

/**
 * 预检里给会话（没勾选时）看的警告：主链入口的 secret 参数只认触发请求里给的值；子流程入口的可选 secret 参数只由默认值或常量提供时，
 * 节点拿到 null。`plan` 是原计划。
 */
function withheldWarnings(plan: RunPlan): string[] {
	const main = plan.main.entry.params
		.filter((d) => d.secret)
		.map(
			(d) =>
				`参数 ${d.name} 是 secret 参数，${WITHHELD_REASON}（场景里的默认值、运行预设里的值都不用）：${d.required ? "触发请求里要给它值" : "触发请求里不给值时节点拿到 null"}，或者请发起人在会话页勾选「联调时可以使用项目密钥」`,
		);
	const sub = fixedSubflowSecrets(plan)
		.filter(({ param }) => !param.required)
		.map(
			({ subflow, param, source }) =>
				`子流程 ${subflow} 的 secret 参数 ${param.name} 由${source}提供，${WITHHELD_REASON}：节点拿到 null`,
		);
	return [...main, ...sub];
}

/** 测试用：{@link fixedSubflowSecrets} 做了多少事。 */
export interface FixedMeter {
	/** 看过的（节点、参数）个数。 */
	units: number;
}

/**
 * 子流程入口的 secret 参数里，由场景里内嵌的值（默认值、异步任务节点传的不是整值引用的值）提供的。
 * 由默认值提供的参数，说明里没有节点，同一个子流程被很多节点调度时说明也一样，只给一条。
 * 次序：按异步任务节点出现的先后；一个子流程由默认值提供的参数排在调度它的第一个节点之后，按声明的顺序。
 */
export function fixedSubflowSecrets(
	plan: RunPlan,
	meter: FixedMeter = { units: 0 },
): { subflow: string; param: ParamDeclaration; source: string }[] {
	const found: { subflow: string; param: ParamDeclaration; source: string }[] = [];
	// 每个子流程：secret 参数（按名字找、按声明的顺序），调度它的节点个数，每个参数被几个节点传了值。
	const subflows = new Map<
		ChainPlan,
		{
			secrets: Map<string, { param: ParamDeclaration; at: number }>;
			nodes: number;
			mapped: Map<string, number>;
		}
	>();
	const infoOf = (sub: ChainPlan) => {
		let info = subflows.get(sub);
		if (!info) {
			const secrets = new Map<string, { param: ParamDeclaration; at: number }>();
			sub.entry.params.forEach((param, at) => {
				meter.units++;
				if (param.secret && !secrets.has(param.name)) secrets.set(param.name, { param, at });
			});
			info = { secrets, nodes: 0, mapped: new Map() };
			subflows.set(sub, info);
		}
		return info;
	};
	// 统计：每个子流程有几个节点调度、每个 secret 参数被几个节点传了值。
	const dispatching: { node: Extract<StoredNode, { kind: "async" }>; sub: ChainPlan }[] = [];
	for (const chain of plan.chains.values()) {
		for (const node of chain.nodes) {
			if (node.kind !== "async") continue;
			const sub = plan.chains.get(plan.dispatch.get(node.id) ?? "");
			if (!sub) continue;
			const info = infoOf(sub);
			info.nodes++;
			for (const name of Object.keys(node.params)) {
				meter.units++;
				if (info.secrets.has(name)) info.mapped.set(name, (info.mapped.get(name) ?? 0) + 1);
			}
			dispatching.push({ node, sub });
		}
	}
	// 按节点出现的先后给出说明。
	const defaultsDone = new Set<ChainPlan>();
	for (const { node, sub } of dispatching) {
		const info = infoOf(sub);
		const own: { param: ParamDeclaration; at: number; source: string }[] = [];
		for (const name of Object.keys(node.params)) {
			meter.units++;
			const declared = info.secrets.get(name);
			if (!declared) continue;
			const source = fixedSource(node, declared.param);
			if (source !== undefined) own.push({ ...declared, source });
		}
		own.sort((a, b) => a.at - b.at);
		for (const { param, source } of own) {
			found.push({ subflow: nodeNameWithId(sub.entry), param, source });
		}
		if (defaultsDone.has(sub)) continue;
		defaultsDone.add(sub);
		for (const { param } of info.secrets.values()) {
			meter.units++;
			// 有节点没给这个参数传值：它取自己的默认值（由所有调度它的节点共用同一句说明）。
			if ((info.mapped.get(param.name) ?? 0) >= info.nodes) continue;
			const source = defaultSource(param);
			if (source !== undefined) found.push({ subflow: nodeNameWithId(sub.entry), param, source });
		}
	}
	return found;
}

/** 子流程的这个 secret 参数没有节点传的值时，取自己的默认值：有默认值（或默认值引用了项目密钥）时说是哪一种，否则 undefined。 */
function defaultSource(d: ParamDeclaration): string | undefined {
	if (d.secret_ref !== undefined) return `它自己的默认值（引用项目密钥 ${d.secret_ref}）`;
	return d.default == null ? undefined : "它自己的默认值";
}

/** 子流程的这个 secret 参数由场景里内嵌的值提供时，说是哪一种；由整值引用提供或者没有值时 undefined。 */
function fixedSource(
	node: Extract<StoredNode, { kind: "async" }>,
	d: ParamDeclaration,
): string | undefined {
	// 只认自有的键（#917）：没映射的 `constructor` 这类参数名会读到原型上的函数，当成传了常量。
	const mapped = Object.hasOwn(node.params, d.name) ? node.params[d.name] : undefined;
	if (mapped === undefined) return defaultSource(d);
	if (mapped === null || isWholeReference(mapped)) return undefined;
	return `异步任务节点 ${node.id} 传的值（不是整值引用的都当作常量）`;
}

/**
 * 派发时输入不符合节点的 schema、不符的输入整值取自这次运行不解析的 secret 参数（值是 null）时，补在错误信息后面的原因；
 * 没有这种输入时是空字符串。
 */
export function withheldNote(
	nodeInputs: Record<string, unknown>,
	inputs: Record<string, unknown>,
	chainParams: Record<string, unknown>,
	declarations: readonly ParamDeclaration[],
	/** 这次处理的工作量记在这里。 */
	work: { units: number } = { units: 0 },
): string {
	const candidates: string[] = [];
	for (const d of declarations) {
		work.units++;
		// 只认自有的键（#917）：参数名是 `toString` 这类名字、链的参数里没有它时，不读原型上的函数。
		if (
			d.secret &&
			((Object.hasOwn(chainParams, d.name) ? chainParams[d.name] : null) ?? null) === null
		)
			candidates.push(d.name);
	}
	if (candidates.length === 0) return "";
	// 按声明的顺序列出名字。
	const wanted = new Set(candidates.map((name) => `params.${name}`));
	const referenced = new Set<string>();
	const entries = Object.entries(nodeInputs);
	work.units += entries.length;
	for (const [input, value] of entries) {
		if (referenced.size === wanted.size) break;
		if (inputs[input] !== null) continue;
		const stack: unknown[] = [value];
		while (stack.length > 0) {
			const item = stack.pop();
			work.units++;
			if (typeof item === "string") {
				work.units += item.length;
				for (const path of referencesIn(item))
					if (path !== null && wanted.has(path)) referenced.add(path);
			} else if (Array.isArray(item)) {
				for (const child of item) stack.push(child);
			} else if (item !== null && typeof item === "object") {
				for (const child of Object.values(item)) stack.push(child);
			}
		}
	}
	const names = candidates.filter((name) => referenced.has(`params.${name}`));
	return names.length === 0 ? "" : `（${WITHHELD_REASON}：${names.join("、")} 是 null）`;
}
