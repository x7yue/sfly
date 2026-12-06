import type { ResolveBudget } from "@sfly/orchestration";
import {
	lockedVersion,
	type ParamDeclaration,
	SECRET_MASK,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { agents, orchestrations, orchestrationVersions } from "../db/schema.js";
import { agentFor, planRun, type RunPlan } from "../engine/chain.js";
import { fillParams, placeholderParams, withPresetValues } from "../engine/params.js";
import type { RunRow } from "../engine/step.js";
import { findPreset, PRESET_NOT_FOUND } from "../presets/preset-store.js";
import { describePresetProblems, presetRefs } from "../presets/preset-validity.js";
import { type PresetRow, presetParamNames, withPresetSecrets } from "../presets/preset-view.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ProjectSecrets } from "../secrets/project-secrets.js";
import { isUuid } from "../util/uuid.js";
import {
	defaultSecretNames,
	secretRefUnknownProblems,
	withRefDefaults,
} from "./default-secret-refs.js";
import {
	AGENT_NOT_GRANTED,
	type AgentUse,
	notGranted,
	paramAgentUses,
	staticAgentUses,
} from "./granted-agents.js";
import { nodeTypesOf, type ParamsCheck, type Preflight } from "./preflight.js";
import {
	planFor,
	presetSecretsToResolve,
	SECRETS_WITHHELD,
	type TriggerPreset,
	triggerInputs,
	WITHHELD_REASON,
	withheldMainProblems,
} from "./withheld-secrets.js";

/** 触发请求：入口参数的取值，和可选的运行预设（它的 ID）。 */
export interface TriggerRequest {
	params: Record<string, unknown>;
	preset?: string | undefined;
	/** 不解析 secret 参数（会话令牌触发、会话没勾选「联调时可以使用项目密钥」，#497）：内嵌的默认值和预设里的值当作没有提供。 */
	withholdSecrets?: boolean;
	/** 能不能把带 secret 值的任务派到工作台（#497）：勾选了「联调时可以使用项目密钥」的会话触发时为 true。 */
	secretsOnWorkbench?: boolean;
	/** 入口参数引用的项目密钥（#503）：参数名 → 密钥名（请求体的同名字段）。 */
	secret_refs?: Record<string, string> | undefined;
	/**
	 * 会话触发时会话勾选的 Agent（#495）：场景用到的 Agent（派发到的、「Agent」类型的输入选的）不全在里面就拒绝（403 `agent_not_granted`）。
	 * 不是会话触发的不给（null 或省略），不限制。
	 */
	grantedAgents?: readonly string[] | null;
}

/** 不能触发：HTTP 状态码、错误码和原因；`details` 是逐条的问题（预检、参数、预设的问题清单）。 */
export interface TriggerRejection {
	ok: false;
	status: 400 | 403 | 404 | 409;
	code: string;
	message: string;
	details?: unknown;
	/**
	 * 会话令牌用了没勾选的 Agent（`agent_not_granted`）、可以批准时（#496）：要放开的 Agent 的名字。路由据此把请求存成待批准的操作；
	 * 名字取自 secret 参数的值时没有（不能批准）。
	 */
	approvableAgents?: string[];
	/** 预检因为版本冲突（`package_version_in_use`）阻断时，要记下的拒绝（不进响应，`engine.ts` 的 trigger 写进库）。 */
	versionConflicts?: VersionConflict[];
}

/** 预检阻断的一次版本冲突：哪个项目、哪台 Agent、哪个节点包的哪个版本，和给用户的说明。 */
interface VersionConflict {
	projectId: ProjectId;
	agentName: string;
	package: string;
	version: string;
	message: string;
}

/** 可以触发：运行用什么版本、什么计划、什么入口参数，以及运行上记下的预设。 */
interface AdmittedTrigger {
	ok: true;
	/** 场景所在的项目：运行属于它（`runs.project_id` 冗余存这一份）。 */
	projectId: ProjectId;
	/** 场景此刻的名称：会话令牌触发的运行，会话里的平台记录写它（#547）。 */
	scenarioName: string;
	/** 场景的最新版本。 */
	version: { id: string; document: StoredOrchestrationDocument };
	plan: RunPlan;
	/** 套用预设、补上默认值之后的入口参数。 */
	params: Record<string, unknown>;
	/** `runs` 里记运行预设的三列（预设的 ID、名称和预设参数的名单）；没有用预设时都是 null。 */
	runPreset: Pick<RunRow, "presetId" | "presetName" | "presetParams">;
	/**
	 * 引用了项目密钥的入口参数（#503）：参数名 → 密钥名，运行预设里的引用和触发请求里的引用合在一起，记在运行上（`runs.secret_refs`）。
	 * `params` 里它们是这一刻解出来的值（检查用、算原值集合用），运行里按 secret 打码（声明不是 secret 的也一样），派发时再从项目密钥
	 * 取当时的值。
	 */
	secretRefs: Record<string, string>;
}

/**
 * 触发准入：场景现在能不能触发、用什么参数触发。读场景、版本和运行预设用调用方的事务 `tx`：
 * 场景行加共享锁，与归档互斥；预设在这个事务里读，预设失效就拒绝（ADR 0024）。
 * 预检读库同样传 `tx`（#380）。只读，不写库；创建运行是调用方的事。
 */
export type TriggerAdmission = (
	tx: Tx,
	orchestrationId: string,
	request: TriggerRequest,
	budget: ResolveBudget,
) => Promise<AdmittedTrigger | TriggerRejection>;

const NO_PRESET: AdmittedTrigger["runPreset"] = {
	presetId: null,
	presetName: null,
	presetParams: null,
};

/**
 * 用了没勾选的 Agent：403 `agent_not_granted`，可以批准时带上要放开的 Agent（#496）。可以批准的还要都是项目里的 Agent：
 * 会话能勾选的只有这些（`lockGrantTargets`），批准放开的不超出能勾选的范围；别的项目的、不存在的照旧 403。
 */
async function notGrantedRejection(
	tx: Tx,
	project: ProjectId,
	refusal: { message: string; agents: string[]; approvable?: string[] },
): Promise<TriggerRejection> {
	const rejection = reject(403, AGENT_NOT_GRANTED, refusal.message, { agents: refusal.agents });
	if (refusal.approvable === undefined) return rejection;
	const known = await tx
		.select({ name: agents.name })
		.from(agents)
		.where(and(eq(agents.projectId, project), inArray(agents.name, refusal.approvable)));
	if (known.length !== refusal.approvable.length) return rejection;
	return { ...rejection, approvableAgents: refusal.approvable };
}

function reject(
	status: TriggerRejection["status"],
	code: string,
	message: string,
	details?: unknown,
): TriggerRejection {
	return details === undefined
		? { ok: false, status, code, message }
		: { ok: false, status, code, message, details };
}

/** 预检的问题里版本冲突的那些：按问题指到的节点得出 Agent、节点包和版本（`preflight.ts` 的 `versionsInUseProblems`）。 */
function versionConflicts(
	projectId: ProjectId,
	doc: StoredOrchestrationDocument,
	problems: readonly { code: string; message: string; node_id?: string }[],
): VersionConflict[] {
	return problems.flatMap((p) => {
		const node = doc.nodes.find((n) => n.id === p.node_id);
		if (p.code !== "package_version_in_use" || node?.kind !== "package") return [];
		return [
			{
				projectId,
				agentName: agentFor(doc, node),
				package: node.package,
				version: lockedVersion(doc.packages, node.package) ?? "",
				message: p.message,
			},
		];
	});
}

const invalidOrchestration = (problems: readonly { message: string }[]) =>
	reject(400, "invalid_orchestration", problems.map((p) => p.message).join("; "), problems);

/** 请求带的运行预设：没带时 undefined；不存在或不属于这个场景时 404。 */
async function requestedPreset(
	tx: Tx,
	orchestrationId: string,
	request: TriggerRequest,
): Promise<{ ok: true; row: PresetRow | undefined } | TriggerRejection> {
	if (request.preset === undefined) return { ok: true, row: undefined };
	const row = isUuid(request.preset)
		? await findPreset(tx, orchestrationId, request.preset)
		: undefined;
	return row ? { ok: true, row } : { ok: false, ...PRESET_NOT_FOUND };
}

/**
 * 请求带了运行预设时用它这次实际用的值（{@link triggerInputs}）填入预设参数（docs/SEMANTICS.md §6「运行预设」）：
 * 已失效返回 409 `preset_invalid`，引用的密钥项目里没有了返回 400 `secret_not_found`，请求里给预设参数传了值返回 400
 * `preset_param_locked`。没带预设时原样返回请求的参数。
 */
function applyPreset(
	request: TriggerRequest,
	declarations: ParamDeclaration[],
	preset: TriggerPreset | undefined,
):
	| {
			ok: true;
			params: Record<string, unknown>;
			runPreset: AdmittedTrigger["runPreset"];
			/** 预设里这次用到的引用：参数名 → 密钥名。 */
			refs: Record<string, string>;
	  }
	| TriggerRejection {
	if (!preset) return { ok: true, params: request.params, runPreset: NO_PRESET, refs: {} };
	// 不解析 secret 参数时这里已经去掉引用和现在声明为 secret 的值（和预检同一个函数），不挡住不用它们的这次触发。
	const invalid = preset.problems;
	if (invalid.length > 0) {
		return reject(
			409,
			"preset_invalid",
			`运行预设「${preset.name}」已失效，不能用来触发：${describePresetProblems(invalid, declarations)}`,
			invalid,
		);
	}
	if (preset.missing.length > 0) {
		return reject(
			400,
			"secret_not_found",
			preset.missing
				.map(
					({ param, secret }) =>
						`这个项目里没有密钥 ${secret}（运行预设「${preset.name}」的参数 ${param} 引用它）`,
				)
				.join("; "),
			preset.missing,
		);
	}
	// 引用的参数按 secret 锁定：请求里给它任何值都拒绝（值是密钥解出来的，不能让调用方猜）。
	const fixed = withPresetValues(request.params, preset.values, preset.secrets);
	if ("locked" in fixed) {
		return reject(
			400,
			"preset_param_locked",
			`参数 ${fixed.locked} 由运行预设「${preset.name}」固定，请求里不要给它传值`,
			{ param: fixed.locked, preset: preset.name },
		);
	}
	return {
		ok: true,
		params: fixed.params,
		runPreset: {
			presetId: preset.id,
			presetName: preset.name,
			presetParams: presetParamNames(preset.stored, declarations),
		},
		refs: presetRefs(preset.stored),
	};
}

/** 按顺序过各道检查：场景和版本、触发前的预检、运行预设、入口参数、按参数实际值做的检查；先不通过的先返回。 */
/**
 * 触发请求里引用的项目密钥（#503）：逐个检查（参数声明了、没有同时给值、不是预设固定的），在触发的事务里解出这一刻的值。
 * 会话没勾选「联调时可以使用项目密钥」时不能引用（#497 的「不解析」，`secret_params_withheld`）；项目里没有这个名字 400 `secret_not_found`
 * （按场景所在的项目找：别的项目里有没有同名的看不出来）。
 */
async function resolveSecretRefs(
	tx: Tx,
	project: ProjectId,
	request: TriggerRequest,
	declarations: readonly ParamDeclaration[],
	presetParams: readonly string[],
	secrets: Pick<ProjectSecrets, "values">,
): Promise<{ ok: true; values: Record<string, unknown> } | TriggerRejection> {
	const refs = Object.entries(request.secret_refs ?? {});
	if (refs.length === 0) return { ok: true, values: {} };
	if (request.withholdSecrets) {
		const problems = refs.map(
			([param, name]) =>
				`参数 ${param} 引用了项目密钥 ${name}：${WITHHELD_REASON}，不能引用项目密钥。在触发请求里直接给值，或者请发起人在会话页勾选「联调时可以使用项目密钥」`,
		);
		return reject(400, SECRETS_WITHHELD, problems.join("; "), problems);
	}
	const locked = refs.find(([param]) => presetParams.includes(param));
	if (locked) {
		return reject(
			400,
			"preset_param_locked",
			`参数 ${locked[0]} 由运行预设固定，请求里不要引用密钥给它`,
			{ param: locked[0] },
		);
	}
	const problems = refs.flatMap(([param]) => {
		if (!declarations.some((d) => d.name === param))
			return [`参数 ${param} 没有声明，不能引用密钥`];
		if (Object.hasOwn(request.params, param)) {
			return [`参数 ${param} 不能同时在 params 里给值、又在 secret_refs 里引用密钥`];
		}
		return [];
	});
	if (problems.length > 0) return reject(400, "invalid_params", problems.join("; "), problems);
	const found = await secrets.values(tx, project, [...new Set(refs.map(([, name]) => name))]);
	const missing = refs.filter(([, name]) => !found.has(name));
	if (missing.length > 0) {
		return reject(
			400,
			"secret_not_found",
			missing
				.map(([param, name]) => `这个项目里没有密钥 ${name}（参数 ${param} 引用它）`)
				.join("; "),
			missing.map(([param, name]) => ({ param, secret: name })),
		);
	}
	return {
		ok: true,
		values: Object.fromEntries(refs.map(([param, name]) => [param, found.get(name)])),
	};
}

export function createTriggerAdmission(checks: {
	preflight: Preflight;
	paramsCheck: ParamsCheck;
	secrets: Pick<ProjectSecrets, "values">;
}): TriggerAdmission {
	return async (tx, orchestrationId, request, budget) => {
		const [orchestration] = await tx
			.select()
			.from(orchestrations)
			.where(eq(orchestrations.id, orchestrationId))
			// 与归档（OrchestrationStore.archive 加排他锁后检查运行中的运行）互斥。
			.for("share");
		if (!orchestration) return reject(404, "not_found", "orchestration not found");
		if (orchestration.archivedAt) {
			return reject(409, "archived", "orchestration is archived; restore it before triggering");
		}
		const [version] = await tx
			.select()
			.from(orchestrationVersions)
			.where(
				and(
					eq(orchestrationVersions.orchestrationId, orchestrationId),
					eq(orchestrationVersions.number, orchestration.headVersion),
				),
			);
		if (!version) return reject(400, "no_version", "orchestration has no saved version");

		// 会话触发的运行只能用会话勾选了的 Agent（#495，granted-agents.ts）：节点派发到的、「Agent」类型的输入里写死的有不在勾选里的
		// 就拒绝。这是权限，不是场景写错了，先于预检判断；引用入口参数的等参数的值定下来再查（下面）。
		const granted = request.grantedAgents ?? null;
		const nodeTypes =
			granted === null
				? new Map()
				: await nodeTypesOf(tx, orchestration.projectId, version.document, version.sessionId);
		const staticUses = staticAgentUses(version.document, nodeTypes);
		const staticRefusal = notGranted(staticUses, granted);
		if (staticRefusal) {
			const rejection = await notGrantedRejection(tx, orchestration.projectId, staticRefusal);
			if (rejection.approvableAgents === undefined) return rejection;
		}
		// 静态的缺项可以批准时（#496）先不返回：同一次触发里引用入口参数选出的 Agent 要等参数定下来才知道，两部分合在一起才是
		// 要批准放开的完整名单（下面按参数值查勾选时合并）。中间别的原因拒绝时（预检、参数……）照旧报静态的缺项，权限先于这些，
		// 也不存成待批准的操作：请求批准了也做不成。
		const admitted = await admitAfterStatic(
			tx,
			orchestrationId,
			request,
			orchestration,
			version,
			nodeTypes,
			granted,
			staticUses,
			budget,
		);
		if (staticRefusal && !admitted.ok && admitted.code !== AGENT_NOT_GRANTED) {
			return reject(403, AGENT_NOT_GRANTED, staticRefusal.message, {
				agents: staticRefusal.agents,
			});
		}
		return admitted;
	};

	/** 静态的 Agent 检查之后的准入；`staticUses` 和按参数值选出的 Agent 合在一起查勾选。 */
	async function admitAfterStatic(
		tx: Tx,
		orchestrationId: string,
		request: TriggerRequest,
		orchestration: typeof orchestrations.$inferSelect,
		version: typeof orchestrationVersions.$inferSelect,
		nodeTypes: Parameters<typeof staticAgentUses>[1],
		granted: readonly string[] | null,
		staticUses: readonly AgentUse[],
		budget: ResolveBudget,
	): Promise<AdmittedTrigger | TriggerRejection> {
		const problems = [
			...(await checks.preflight(
				tx,
				orchestration.projectId,
				version.document,
				version.sessionId,
				request.secretsOnWorkbench ?? false,
			)),
			...(await secretRefUnknownProblems(
				tx,
				orchestration.projectId,
				version.document,
				request.withholdSecrets ?? false,
			)),
		];
		if (problems.length > 0) {
			return {
				...invalidOrchestration(problems),
				versionConflicts: versionConflicts(orchestration.projectId, version.document, problems),
			};
		}
		const plan = planRun(version.document);
		if ("errors" in plan) {
			return invalidOrchestration(
				plan.errors.map((message) => ({ code: "not_supported", message })),
			);
		}

		const preset = await requestedPreset(tx, orchestrationId, request);
		if (!preset.ok) return preset;
		// 这次运行实际用的计划和预设值（不解析 secret 参数时去掉了默认值、常量和预设里按 secret 对待的值，和预检同一个函数）：
		// 入口参数、预设、参数检查都按它。
		const rows = preset.row ? [preset.row] : [];
		const withheld = request.withholdSecrets ?? false;
		// 预设引用的密钥和默认值引用的密钥一起解密（#503）：这一刻的值只用来检查和补参数，运行里记引用。
		const secretValues = await checks.secrets.values(tx, orchestration.projectId, [
			...presetSecretsToResolve(rows, withheld),
			...defaultSecretNames(planFor(plan, withheld)),
		]);
		const inputs = triggerInputs(plan, rows, withheld, secretValues);
		// 检查用的计划：默认值引用项目密钥的参数补上密钥的值（只在这里用，运行存的是原计划）。
		const effective = withRefDefaults(inputs.plan, secretValues);
		const declarations = effective.main.entry.params;
		const applied = applyPreset(request, declarations, inputs.presets[0]);
		if (!applied.ok) return applied;
		const referenced = await resolveSecretRefs(
			tx,
			orchestration.projectId,
			request,
			declarations,
			applied.runPreset.presetParams ?? [],
			checks.secrets,
		);
		if (!referenced.ok) return referenced;
		const provided = { ...applied.params, ...referenced.values };
		// 没有给值、默认值引用项目密钥的主链参数：和触发请求里的引用一样记在运行上，派发时取密钥当时的值。
		const defaultRefs = Object.fromEntries(
			declarations.flatMap((d) =>
				d.secret_ref === undefined || Object.hasOwn(provided, d.name)
					? []
					: [[d.name, d.secret_ref]],
			),
		) as Record<string, string>;
		const lost = Object.entries(defaultRefs).filter(([, name]) => !secretValues.has(name));
		if (lost.length > 0) {
			return reject(
				400,
				"secret_not_found",
				lost
					.map(([param, name]) => `这个项目里没有密钥 ${name}（参数 ${param} 的默认值引用它）`)
					.join("; "),
				lost.map(([param, secret]) => ({ param, secret })),
			);
		}
		const secretRefs = { ...defaultRefs, ...applied.refs, ...(request.secret_refs ?? {}) };
		if (request.withholdSecrets) {
			// 子流程的那部分是 `triggerInputs` 按原计划算好的（预检展示的就是它），主链入口的要看这次请求给了什么。
			const withheld = [
				...withheldMainProblems(declarations, applied.params),
				...inputs.withheld.problems,
			];
			if (withheld.length > 0) return reject(400, SECRETS_WITHHELD, withheld.join("; "), withheld);
		}
		// 请求里 secret 参数的值是读取接口打的码 ******：它不是值，不能当成值传给节点（预设固定的值不在 request.params 里）。
		const placeholders = placeholderParams(declarations, request.params);
		if (placeholders.length > 0) {
			const errors = placeholders.map(
				(name) =>
					`参数 ${name} 的值是 ${SECRET_MASK}：这是读取时给 secret 参数打的码，不是值。不传这个参数就用默认值，要用别的值就传真正的值`,
			);
			return reject(400, "invalid_params", errors.join("; "), errors);
		}
		const filled = fillParams(declarations, provided);
		if ("errors" in filled) {
			return reject(400, "invalid_params", filled.errors.join("; "), filled.errors);
		}
		const { presetName, presetParams } = applied.runPreset;
		// 「Agent」类型的输入引用入口参数的，按这次的实际值查勾选（值取自 secret 参数时说明里打码）；同样先于按参数值做的其它检查。
		const checkedPlan = withPresetSecrets(effective, new Set(Object.keys(secretRefs)));
		const paramRefusal = notGranted(
			[...staticUses, ...paramAgentUses(checkedPlan, filled.params, nodeTypes, budget)],
			granted,
		);
		if (paramRefusal) {
			return notGrantedRejection(tx, orchestration.projectId, paramRefusal);
		}
		const paramProblems = await checks.paramsCheck(
			tx,
			orchestration.projectId,
			version.document,
			version.sessionId,
			// 这次运行用的计划，引用了项目密钥的参数（预设里的和请求里的）在检查里同样是 secret：说明不回显它们的值，大小也算上。
			checkedPlan,
			filled.params,
			{
				preset:
					presetName === null ? null : { name: presetName, params: new Set(presetParams ?? []) },
				given: new Set([...Object.keys(request.params), ...Object.keys(request.secret_refs ?? {})]),
			},
			budget,
		);
		if (paramProblems.length > 0) {
			return reject(
				400,
				"invalid_params",
				paramProblems.map((p) => p.message).join("; "),
				paramProblems,
			);
		}
		return {
			ok: true,
			projectId: orchestration.projectId,
			scenarioName: orchestration.name,
			version: { id: version.id, document: version.document },
			plan,
			params: filled.params,
			runPreset: applied.runPreset,
			secretRefs,
		};
	}
}
