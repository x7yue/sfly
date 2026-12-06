// 写入时打码（#505，ADR 0029「密钥」）：引擎写进库的参数、输入、输出、错误先按运行的原值集合打码，原值留在运行的加密副本里，
// 解析引用时从副本取回。没有标记的运行（`runs.masked_on_write`）原样写，照旧在读取时打码。
import {
	InvalidReferenceError,
	type ResolveBudget,
	type ResolveScope,
	resolveInputs,
} from "@sfly/orchestration";
import type { ParamDeclaration, StoredOrchestrationDocument } from "@sfly/schema";
import { eq } from "drizzle-orm";
import { runs } from "../db/schema.js";
import {
	type MaskTally,
	maskParams,
	maskRecord,
	type SecretSet,
	secretParamNames,
	secretParamValues,
	secretSetOf,
} from "../logs/secrets.js";
import type { ProjectSecrets } from "../secrets/project-secrets.js";
import type { RunSecrets } from "../secrets/run-secrets.js";
import type { RunVault } from "../secrets/run-vault.js";
import { asStoredJson } from "../util/jsonb.js";
import type { RunPlan } from "./chain.js";
import { chainInstanceId } from "./ids.js";
import type { RunRow, Step } from "./step.js";

/** 写进 jsonb 再读回来的样子（键序，`util/jsonb.ts`）：副本里的原值和以前从库里读回来的原值一样，打码认的写法也一样。 */
const stored = (value: Record<string, unknown>) => asStoredJson(value) as Record<string, unknown>;

/** 加进值集合（同一个值只记一次）。 */
function withValues(vault: RunVault, values: readonly unknown[]): RunVault {
	const known = new Set(vault.values.map((v) => JSON.stringify(v)));
	const added = values.filter((v) => !known.has(JSON.stringify(v)));
	return added.length === 0 ? vault : { ...vault, values: [...vault.values, ...added] };
}

/** 打码前后不一样的那些键的原值：解析引用时盖回打码后的那一份上。 */
function changed(
	raw: Record<string, unknown>,
	masked: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(Object.entries(raw).filter(([key, value]) => masked[key] !== value));
}

/**
 * 触发时就知道的 secret 值：入口声明为 secret 的参数；各个异步任务节点映射进子流程 secret 参数的值里，只用常量、
 * 和主链上只用运行参数的（映射引用上游输出的，要等上游交结果才知道，在创建子流程实例时再加）。
 */
function valuesKnownAtTrigger(
	document: StoredOrchestrationDocument,
	plan: RunPlan,
	params: Record<string, unknown>,
	budget: ResolveBudget,
): unknown[] {
	const values = secretParamValues(plan.main.entry.params, params);
	for (const chain of plan.chains.values()) {
		const scope: ResolveScope = {
			params: chain === plan.main ? params : {},
			earlierOutputs: new Map(),
		};
		for (const node of chain.nodes) {
			if (node.kind !== "async") continue;
			const target = plan.chains.get(plan.dispatch.get(node.id) ?? "");
			if (!target) continue;
			const secret = secretParamNames(document, target.entry.id);
			for (const [name, expression] of Object.entries(node.params)) {
				if (!secret.has(name)) continue;
				try {
					const value = resolveInputs({ value: expression }, scope, budget).value;
					if (value !== undefined && value !== null) values.push(value);
				} catch {
					// 引用了上游输出或子流程自己的参数：创建子流程实例时才知道。
				}
			}
		}
	}
	return values;
}

/** 节点输出打码的结果（{@link WriteMasking.outputs}）。 */
export interface MaskedOutputs {
	/** 打码后的，存进 `tasks.outputs`。 */
	outputs: Record<string, unknown>;
	/** 打码后和原样不一样时，留在副本里的原样的一份：`value` 是它，`keep()` 写进副本。 */
	copy?: { value: Record<string, unknown>; keep(): Promise<void> };
}

/** 引擎写进库之前打码；不在写入时打码的运行原样返回。 */
export class WriteMasking {
	constructor(
		private readonly secrets: RunSecrets,
		/** 项目密钥（#503）：主链参数里引用了密钥的，派发时从这里取当时的值（{@link rawScope}）。 */
		private readonly projectSecrets: Pick<ProjectSecrets, "values">,
	) {}

	/**
	 * 新运行：打码后的参数（存进 `runs.params` 和主链实例），和它的副本（原值集合、主链参数里打码后不一样的原值）。
	 * 副本在运行那一行写进库之后用 {@link saveVault} 存。
	 */
	firstVault(at: {
		document: StoredOrchestrationDocument;
		plan: RunPlan;
		chainInstanceId: string;
		params: Record<string, unknown>;
		/**
		 * 引用了项目密钥的参数名（#503，运行预设里的和触发请求里的）：`params` 里是触发这一刻解出来的值，同样是这次运行的 secret 值
		 * （声明不是 secret 的也一样）；但不存进副本的参数原值，派发时按引用取当时的值（{@link rawScope}）。
		 */
		refs: readonly string[];
		budget: ResolveBudget;
	}): { params: Record<string, unknown>; oversize: boolean; vault: RunVault } {
		const empty: RunVault = { values: [], params: {}, outputs: {} };
		const raw = stored(at.params);
		const names = new Set([...secretParamNames(at.document, at.plan.main.entry.id), ...at.refs]);
		const referenced = at.refs.flatMap((name) => (raw[name] == null ? [] : [raw[name]]));
		const vault = withValues(empty, [
			...valuesKnownAtTrigger(at.document, at.plan, raw, at.budget),
			...referenced,
		]);
		const set = secretSetOf(vault.values);
		const params = maskParams(raw, names, set);
		const kept = Object.fromEntries(
			Object.entries(changed(raw, params)).filter(([name]) => !at.refs.includes(name)),
		);
		return {
			params,
			oversize: set.oversize,
			vault: { ...vault, params: { [at.chainInstanceId]: kept } },
		};
	}

	saveVault(step: Step, runId: string, vault: RunVault): Promise<void> {
		return this.secrets.write(step, runId, vault);
	}

	/**
	 * 子流程入口的 secret 参数没有传值、默认值引用项目密钥的（#503，ADR 0034）：创建子流程实例时（引擎的 `#spawn`）取密钥当时的值，补进传入的参数
	 * （不解析 secret 参数的运行，计划里已经去掉了默认值的引用，#497）
	 * （之后照常补默认值、检查类型，值经 {@link chainParams} 进原值集合和副本里这个链实例的参数原值，子流程里的重试用这一份）。
	 * 密钥已经被删掉时抛出 {@link InvalidReferenceError}，子流程的创建以配置错误失败。
	 */
	async refDefaults(
		step: Step,
		run: RunRow,
		declarations: readonly ParamDeclaration[],
		mapped: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const refs = declarations.flatMap((d) =>
			d.secret_ref === undefined || Object.hasOwn(mapped, d.name)
				? []
				: [[d.name, d.secret_ref] as const],
		);
		if (refs.length === 0) return mapped;
		// 升级前开始、不在写入时打码的运行（`masked_on_write` 为假）：它的链实例参数和任务输入原样落库、读取时才按当时的值打码，
		// 取出来的密钥值会以明文写进两张表，所以不取，子流程的创建以配置错误失败。
		if (!run.maskedOnWrite) {
			throw new InvalidReferenceError(
				`子流程参数 ${refs.map(([param]) => param).join("、")} 的默认值已经改成引用项目密钥（升级时搬的），这次运行在升级之前开始，不能在里面取密钥：重新触发`,
			);
		}
		const found = await this.projectSecrets.values(
			step.tx,
			run.projectId,
			refs.map(([, name]) => name),
		);
		const missing = refs.find(([, name]) => !found.has(name));
		if (missing) {
			throw new InvalidReferenceError(
				`子流程参数 ${missing[0]} 的默认值引用的项目密钥 ${missing[1]} 在这个项目里没有：设好这个密钥，或者给这个参数传值`,
			);
		}
		return {
			...mapped,
			...Object.fromEntries(refs.map(([param, name]) => [param, found.get(name)])),
		};
	}

	/** 子流程实例的参数：它的 secret 参数的值加进原值集合，返回打码后的参数（存进链实例和异步任务节点的输入）。 */
	async chainParams(
		step: Step,
		run: RunRow,
		at: {
			document: StoredOrchestrationDocument;
			chainId: string;
			chainInstanceId: string;
			declarations: ReadonlyArray<{ name: string; secret?: boolean | undefined }>;
			params: Record<string, unknown>;
		},
	): Promise<Record<string, unknown>> {
		if (!run.maskedOnWrite) return at.params;
		const raw = stored(at.params);
		const before = await this.secrets.vault(step, run.id);
		const grown = withValues(before, secretParamValues(at.declarations, raw));
		const set = secretSetOf(grown.values);
		const params = maskParams(raw, secretParamNames(at.document, at.chainId), set);
		if (set.oversize && !run.secretsOversize) {
			await step.tx.update(runs).set({ secretsOversize: true }).where(eq(runs.id, run.id));
		}
		await this.secrets.write(step, run.id, {
			...grown,
			params: { ...grown.params, [at.chainInstanceId]: changed(raw, params) },
		});
		return params;
	}

	/**
	 * 节点的输出：`outputs` 是打码后的（存进 `tasks.outputs`）；和打码后不一样时，原样的一份留在副本里给下游解析：
	 * `copy.value` 是这一份，`copy.keep()` 把它写进副本。这里只算，不写：写之前要先过运行的结果总量（run-input-quota.ts）。
	 */
	async outputs(
		step: Step,
		run: RunRow,
		taskId: string,
		outputs: Record<string, unknown>,
	): Promise<MaskedOutputs> {
		if (!run.maskedOnWrite) return { outputs };
		const vault = await this.secrets.vault(step, run.id);
		const raw = stored(outputs);
		const masked = maskRecord(raw, secretSetOf(vault.values));
		if (masked === raw) return { outputs };
		return {
			outputs: masked,
			copy: {
				value: raw,
				keep: () =>
					this.secrets.write(step, run.id, {
						...vault,
						outputs: { ...vault.outputs, [taskId]: raw },
					}),
			},
		};
	}

	/** 这次运行此刻的值集合；不在写入时打码的运行是 undefined。 */
	async set(step: Step, run: RunRow): Promise<SecretSet | undefined> {
		if (!run.maskedOnWrite) return undefined;
		return secretSetOf((await this.secrets.vault(step, run.id)).values);
	}

	/** 任务的输入（包节点派发时解析出来的）。 */
	async record(
		step: Step,
		run: RunRow,
		value: Record<string, unknown>,
		tally?: MaskTally,
	): Promise<Record<string, unknown>> {
		const set = await this.set(step, run);
		return set ? maskRecord(value, set, tally) : value;
	}

	/** 错误信息、错误位置。 */
	async text<T extends string | undefined>(step: Step, run: RunRow, text: T): Promise<T> {
		if (text === undefined || text === "") return text;
		const set = await this.set(step, run);
		return (set ? set.mask(text) : text) as T;
	}

	/**
	 * 解析引用的作用域换成原值：参数、前面节点的输出里打码过的，从副本取回。主链实例的参数里引用了项目密钥的（#503，`runs.secret_refs`），
	 * 每次都从项目密钥取当时的值（ADR 0029：重试按引用重新解析，密钥中途被替换时拿到新值），新出现的值加进原值集合；
	 * 密钥已经被删掉时抛出 {@link InvalidReferenceError}，这次派发（或子流程的创建）以配置错误失败。
	 */
	async rawScope(
		step: Step,
		run: RunRow,
		chainInstanceId: string,
		scope: ResolveScope,
		taskIds: ReadonlyMap<string, string>,
	): Promise<ResolveScope> {
		if (!run.maskedOnWrite) return scope;
		const vault = await this.secrets.vault(step, run.id);
		const earlierOutputs = new Map(scope.earlierOutputs);
		for (const [nodeId, taskId] of taskIds) {
			const raw = vault.outputs[taskId];
			if (raw) earlierOutputs.set(nodeId, raw);
		}
		const fromSecrets = await this.#referenced(step, run, chainInstanceId, vault);
		return {
			...scope,
			params: { ...scope.params, ...vault.params[chainInstanceId], ...fromSecrets },
			earlierOutputs,
		};
	}

	/** 主链实例的参数里引用了项目密钥的：取当时的值，新的值写进副本的原值集合（同一个事务）。别的链实例没有引用。 */
	async #referenced(
		step: Step,
		run: RunRow,
		instance: string,
		vault: RunVault,
	): Promise<Record<string, unknown>> {
		const refs = Object.entries(run.secretRefs);
		if (refs.length === 0 || instance !== chainInstanceId(run.id)) return {};
		const found = await this.projectSecrets.values(
			step.tx,
			run.projectId,
			refs.map(([, name]) => name),
		);
		const missing = refs.find(([, name]) => !found.has(name));
		if (missing) {
			throw new InvalidReferenceError(
				`参数 ${missing[0]} 引用的项目密钥 ${missing[1]} 已经删除：重新设置这个密钥，或者重新触发`,
			);
		}
		const values = Object.fromEntries(refs.map(([param, name]) => [param, found.get(name)]));
		const grown = withValues(vault, Object.values(values));
		if (grown !== vault) {
			await this.secrets.write(step, run.id, grown);
			if (secretSetOf(grown.values).oversize && !run.secretsOversize) {
				await step.tx.update(runs).set({ secretsOversize: true }).where(eq(runs.id, run.id));
			}
		}
		return values;
	}
}
