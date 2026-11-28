// 会话令牌触发、会话没勾选「联调时可以使用项目密钥」的运行不解析 secret 参数（#497，ADR 0029「助手会话」）：场景版本里内嵌的值
// （入口和子流程入口的默认值、异步任务节点传给子流程 secret 参数的值，除非整个值就是一个引用）和运行预设里按 secret 对待的值
// 都当作没有提供，只用触发请求里给的值。
// 「不解析」只在这里定义：触发准入、预检、加密副本和引擎都用 {@link planFor} 给出的计划和 {@link presetValuesFor} 给出的预设值。
import { referencesIn, wholeReference } from "@sfly/orchestration";
import type { ParamDeclaration, StoredNode } from "@sfly/schema";
import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/database.js";
import { sessions } from "../db/schema.js";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
import { type PresetRow, presetSecretNames } from "../presets/preset-view.js";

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
export function withheldPlan(plan: RunPlan): RunPlan {
	const converted = new Map<ChainPlan, ChainPlan>();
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
					? { ...node, params: withoutSecretConstants(node.params, sub.entry.params) }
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
export const isWholeReference = (value: unknown): boolean =>
	typeof value === "string" && wholeReference(value) !== undefined;

/** 声明里去掉 secret 参数的默认值。 */
export function withoutSecretDefaults(declarations: ParamDeclaration[]): ParamDeclaration[] {
	return declarations.map((d) => {
		if (!d.secret || d.default === undefined) return d;
		const { default: _, ...rest } = d;
		return rest;
	});
}

/**
 * 这次触发用的一个运行预设：实际用的值（{@link presetValuesFor}），和其中按 secret 对待的名字（{@link presetSecretNames}，只算实际用的值里有的：
 * 不解析时去掉的值，它的标记也不再套到同名参数上）。
 */
export interface TriggerPreset {
	id: string;
	name: string;
	values: Record<string, unknown>;
	secrets: ReadonlySet<string>;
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
 * 这次触发实际用的东西：计划、预设实际用的值和其中按 secret 对待的名字、不解析拿掉了什么。触发准入（一个预设）先算它再判断；预检（场景的全部预设）
 * 调同一个函数，只把结果展示出来：大小检查、短值警告、预设能不能用、不解析的阻断和警告都只看它，不另外推。`plan` 是版本的原计划。
 */
export function triggerInputs(
	plan: RunPlan,
	presets: readonly Pick<PresetRow, "id" | "name" | "values" | "secretParams">[],
	withheld: boolean,
): TriggerInputs {
	const effective = planFor(plan, withheld);
	const declarations = effective.main.entry.params;
	return {
		plan: effective,
		presets: presets.map((preset) => {
			const values = presetValuesFor(preset, declarations, withheld);
			const marked = presetSecretNames(preset, declarations);
			return {
				id: preset.id,
				name: preset.name,
				values,
				secrets: new Set(Object.keys(values).filter((name) => marked.has(name))),
			};
		}),
		withheld: withheld
			? { problems: withheldSubflowProblems(plan), warnings: withheldWarnings(plan) }
			: { problems: [], warnings: [] },
	};
}

/**
 * 这次触发用这个预设时实际用的值：不解析 secret 参数时去掉预设里按 secret 对待的值（{@link presetSecretNames}：带标记的，或者现在声明为
 * secret 的，ADR 0033），否则原样。触发准入和预检都用它，预设能不能用、固定哪些参数、大小和短值警告都按它算。
 */
export function presetValuesFor(
	preset: Pick<PresetRow, "values" | "secretParams">,
	declarations: readonly ParamDeclaration[],
	withheld: boolean,
): Record<string, unknown> {
	if (!withheld) return preset.values;
	const secrets = presetSecretNames(preset, declarations);
	return Object.fromEntries(Object.entries(preset.values).filter(([name]) => !secrets.has(name)));
}

/** 异步任务节点传给子流程的值里，传给 secret 参数的只在整个值就是一个引用时保留（{@link isWholeReference}），其余去掉。 */
function withoutSecretConstants(
	mapping: Record<string, unknown>,
	declarations: readonly ParamDeclaration[],
): Record<string, unknown> {
	const secrets = new Set(declarations.filter((d) => d.secret).map((d) => d.name));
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
	return declarations
		.filter((d) => d.secret && d.required && (provided[d.name] ?? null) === null)
		.map(
			(d) =>
				`参数 ${d.name} 是 secret 参数，${WITHHELD_REASON}（场景里的默认值、运行预设里的值都不用）：${HOW_TO_ALLOW}`,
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

/** 子流程入口的 secret 参数里，由场景里内嵌的值（默认值、异步任务节点传的不是整值引用的值）提供的。 */
function fixedSubflowSecrets(
	plan: RunPlan,
): { subflow: string; param: ParamDeclaration; source: string }[] {
	const found: { subflow: string; param: ParamDeclaration; source: string }[] = [];
	for (const chain of plan.chains.values()) {
		for (const node of chain.nodes) {
			if (node.kind !== "async") continue;
			const sub = plan.chains.get(plan.dispatch.get(node.id) ?? "");
			if (!sub) continue;
			for (const param of sub.entry.params) {
				if (!param.secret) continue;
				const source = fixedSource(node, param);
				if (source !== undefined) found.push({ subflow: subflowName(sub.entry), param, source });
			}
		}
	}
	return found;
}

/** 子流程的这个 secret 参数由场景里内嵌的值提供时，说是哪一种；由整值引用提供或者没有值时 undefined。 */
function fixedSource(
	node: Extract<StoredNode, { kind: "async" }>,
	d: ParamDeclaration,
): string | undefined {
	const mapped = node.params[d.name];
	if (mapped === undefined) return d.default == null ? undefined : "它自己的默认值";
	if (mapped === null || isWholeReference(mapped)) return undefined;
	return `异步任务节点 ${node.id} 传的值（不是整值引用的都当作常量）`;
}

const subflowName = (entry: { id: string; name?: string | undefined }) =>
	entry.name ? `${entry.name}（${entry.id}）` : entry.id;

/**
 * 派发时输入不符合节点的 schema、不符的输入整值取自这次运行不解析的 secret 参数（值是 null）时，补在错误信息后面的原因；
 * 没有这种输入时是空字符串。
 */
export function withheldNote(
	nodeInputs: Record<string, unknown>,
	inputs: Record<string, unknown>,
	chainParams: Record<string, unknown>,
	declarations: readonly ParamDeclaration[],
): string {
	const names = declarations
		.filter((d) => d.secret && (chainParams[d.name] ?? null) === null)
		.map((d) => d.name)
		.filter((name) =>
			Object.entries(nodeInputs).some(
				([input, value]) =>
					inputs[input] === null && referencesIn(value).includes(`params.${name}`),
			),
		);
	return names.length === 0 ? "" : `（${WITHHELD_REASON}：${names.join("、")} 是 null）`;
}
