// 场景版本里 secret 参数的默认值引用项目密钥（#503，ADR 0034）：触发准入和预检要按密钥的值检查（补参数、类型、大小、短值），
// 但版本、计划里只有密钥名。这里给出要解密哪些密钥，和一份把值补成默认值的计划：只在检查里用，不存、不返回，引擎缓存的计划不变。
import type { ParamDeclaration, StoredOrchestrationDocument } from "@sfly/schema";
import type { Db, Tx } from "../db/database.js";
import type { ChainPlan, RunPlan } from "../engine/chain.js";
import { secretRefUnknownWarnings } from "../orchestrations/secret-defaults.js";
import type { ProjectId } from "../projects/project-id.js";
import { secretNamesIn } from "../secrets/project-secrets.js";
import type { PreflightProblem } from "./preflight.js";

/** 计划里各条链入口的参数默认值引用的密钥名（去重）。不解析 secret 参数的计划里已经没有引用（`withheld-secrets.ts`）。 */
export function defaultSecretNames(plan: RunPlan): string[] {
	return [
		...new Set(
			[...plan.chains.values()].flatMap((chain) =>
				chain.entry.params.flatMap((d) => (d.secret_ref === undefined ? [] : [d.secret_ref])),
			),
		),
	];
}

/**
 * 检查用的计划：默认值引用项目密钥的参数，把密钥的值（`values`，按密钥名）写成它的 `default`；项目里没有的密钥不补。
 * 返回新的对象，原计划不变；主链在 `chains` 里也是同一个对象。
 */
export function withRefDefaults(plan: RunPlan, values: ReadonlyMap<string, unknown>): RunPlan {
	if (defaultSecretNames(plan).length === 0) return plan;
	const fill = (params: ParamDeclaration[]) =>
		params.map((d) =>
			d.secret_ref !== undefined && values.has(d.secret_ref)
				? { ...d, default: values.get(d.secret_ref) }
				: d,
		);
	const converted = new Map<ChainPlan, ChainPlan>();
	const convert = (chain: ChainPlan): ChainPlan => {
		const known = converted.get(chain);
		if (known) return known;
		const next: ChainPlan = {
			...chain,
			entry: { ...chain.entry, params: fill(chain.entry.params) } as ChainPlan["entry"],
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
 * 触发前的阻断项：secret 参数的默认值引用了项目里没有的密钥（保存时只提醒）。不解析 secret 参数的触发（#497，`withheld`）不用默认值的
 * 引用（和默认值一样当作没有提供），没有这一项。触发准入和预检都用它。
 */
export async function secretRefUnknownProblems(
	db: Db | Tx,
	project: ProjectId,
	doc: StoredOrchestrationDocument,
	withheld: boolean,
): Promise<PreflightProblem[]> {
	if (withheld) return [];
	return secretRefUnknownWarnings(doc, await secretNamesIn(db, project)).map((w) => ({
		code: w.code,
		message: w.message,
		node_id: w.node_id,
	}));
}
