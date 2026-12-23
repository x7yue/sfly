import type { ResolveBudget } from "@sfly/orchestration";
import { type ParamDeclaration, SECRET_MASK, type StoredOrchestrationDocument } from "@sfly/schema";
import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/database.js";
import { orchestrations, orchestrationVersions } from "../db/schema.js";
import { planRun, type RunPlan } from "../engine/chain.js";
import { fillParams, placeholderParams, withPresetValues } from "../engine/params.js";
import type { RunRow } from "../engine/step.js";
import { findPreset, PRESET_NOT_FOUND } from "../presets/preset-store.js";
import { describePresetProblems, presetRefs } from "../presets/preset-validity.js";
import { type PresetRow, presetParamNames, withPresetSecrets } from "../presets/preset-view.js";
import type { ProjectId } from "../projects/project-id.js";
import type { ProjectSecrets } from "../secrets/project-secrets.js";
import { boundList } from "../util/error-limits.js";
import { isUuid } from "../util/uuid.js";
import {
	defaultSecretNames,
	secretRefUnknownProblems,
	withRefDefaults,
} from "./default-secret-refs.js";
import type { ParamsCheck, Preflight } from "./preflight.js";
import { presetSecretsToResolve, type TriggerPreset, triggerInputs } from "./secret-plan.js";
import { secretRefProblems } from "./secret-refs.js";
import { type VersionConflict, versionConflicts } from "./version-conflicts.js";

/** 触发请求：入口参数的取值，和可选的运行预设（它的 ID）。 */
export interface TriggerRequest {
	params: Record<string, unknown>;
	preset?: string | undefined;
	/** 入口参数引用的项目密钥（#503）：参数名 → 密钥名（请求体的同名字段）。 */
	secret_refs?: Record<string, string> | undefined;
}

/** 不能触发：HTTP 状态码、错误码和原因；`details` 是逐条的问题（预检、参数、预设的问题清单）。 */
export interface TriggerRejection {
	ok: false;
	status: 400 | 403 | 404 | 409;
	code: string;
	message: string;
	details?: unknown;
	/** 预检因为版本冲突（`package_version_in_use`）阻断时，要记下的拒绝（不进响应，`engine.ts` 的 trigger 写进库）。 */
	versionConflicts?: VersionConflict[];
}

/** 可以触发：运行用什么版本、什么计划、什么入口参数，以及运行上记下的预设。 */
interface AdmittedTrigger {
	ok: true;
	/** 场景所在的项目：运行属于它（`runs.project_id` 冗余存这一份）。 */
	projectId: ProjectId;
	/** 场景的最新版本。 */
	version: { id: string; document: StoredOrchestrationDocument };
	plan: RunPlan;
	/** 套用预设、补上默认值之后的入口参数。 */
	params: Record<string, unknown>;
	/** `runs` 里记运行预设的四列（预设的 ID、名称、预设参数的名单、本次临时修改的预设参数名单）；没有用预设时都是 null。 */
	runPreset: Pick<RunRow, "presetId" | "presetName" | "presetParams" | "presetOverriddenParams">;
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
	presetOverriddenParams: null,
};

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
 * 请求带了运行预设时用它这次实际用的值（{@link triggerInputs}）合并预设参数与本次触发的临时覆盖
 * （docs/SEMANTICS.md §6「运行预设」，#1448）：
 * 已失效返回 409 `preset_invalid`，实际仍需使用的预设引用密钥项目里没有了返回 400 `secret_not_found`
 * （本次已通过 `params` 或 `secret_refs` 覆盖的预设参数不受原预设缺失密钥阻断）。
 * 没带预设时原样返回请求的参数。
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
			/** 预设里这次实际沿用的引用：参数名 → 密钥名（被本次 params 或 secret_refs 覆盖的不再包含）。 */
			refs: Record<string, string>;
	  }
	| TriggerRejection {
	if (!preset) return { ok: true, params: request.params, runPreset: NO_PRESET, refs: {} };
	const invalid = preset.problems;
	if (invalid.length > 0) {
		return reject(
			409,
			"preset_invalid",
			`运行预设「${preset.name}」已失效，不能用来触发：${describePresetProblems(invalid, declarations)}`,
			invalid,
		);
	}
	const reqRefs = request.secret_refs ?? {};
	// 预设引用的密钥已缺失时，只拒绝本次仍需使用它的触发；本次已显式用新值或新 secret_ref 覆盖的参数不阻断。
	const uncoveredMissing = preset.missing.filter(
		({ param }) => !Object.hasOwn(request.params, param) && !Object.hasOwn(reqRefs, param),
	);
	if (uncoveredMissing.length > 0) {
		const list = boundList(
			uncoveredMissing,
			({ param, secret }) =>
				`这个项目里没有密钥 ${secret}（运行预设「${preset.name}」的参数 ${param} 引用它）`,
		);
		return reject(400, "secret_not_found", list.message);
	}
	const merged = withPresetValues(
		request.params,
		reqRefs,
		preset.values,
		presetRefs(preset.stored),
	);
	const allPresetParams = presetParamNames(preset.stored, declarations);
	return {
		ok: true,
		params: merged.params,
		runPreset: {
			presetId: preset.id,
			presetName: preset.name,
			presetParams: allPresetParams,
			presetOverriddenParams: allPresetParams.filter((name) => merged.overridden.has(name)),
		},
		refs: merged.presetRefs,
	};
}

/**
 * 触发请求里引用的项目密钥（#503，#1448 起允许覆盖运行预设参数）：逐个检查（参数声明了、没有同时给值），
 * 在触发的事务里解出这一刻的值。项目里没有这个名字 400 `secret_not_found`（按场景所在的项目找：别的项目里有没有同名的看不出来）。
 */
async function resolveSecretRefs(
	tx: Tx,
	project: ProjectId,
	request: TriggerRequest,
	declarations: readonly ParamDeclaration[],
	secrets: Pick<ProjectSecrets, "values">,
): Promise<{ ok: true; values: Record<string, unknown> } | TriggerRejection> {
	const refs = Object.entries(request.secret_refs ?? {});
	if (refs.length === 0) return { ok: true, values: {} };
	const checked = secretRefProblems(refs, declarations, request.params);
	if (checked) {
		const list = boundList(checked.problems, (problem) => problem);
		return reject(400, "invalid_params", list.message, list.details);
	}
	const found = await secrets.values(tx, project, [...new Set(refs.map(([, name]) => name))]);
	const missing = refs.filter(([, name]) => !found.has(name));
	if (missing.length > 0) {
		const list = boundList(
			missing,
			([param, name]) => `这个项目里没有密钥 ${name}（参数 ${param} 引用它）`,
			([param, name]) => ({ param, secret: name }),
		);
		return reject(400, "secret_not_found", list.message, list.details);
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

		const problems = [
			...(await checks.preflight(tx, orchestration.projectId, version.document)),
			...(await secretRefUnknownProblems(tx, orchestration.projectId, version.document)),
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
		// 这次运行实际用的计划和预设值（和预检同一个函数）：入口参数、预设、参数检查都按它。
		const rows = preset.row ? [preset.row] : [];
		// 预设引用的密钥和默认值引用的密钥一起解密（#503）：这一刻的值只用来检查和补参数，运行里记引用。
		const secretValues = await checks.secrets.values(tx, orchestration.projectId, [
			...presetSecretsToResolve(rows),
			...defaultSecretNames(plan),
		]);
		const inputs = triggerInputs(plan, rows, secretValues);
		// 检查用的计划：默认值引用项目密钥的参数补上密钥的值（只在这里用，运行存的是原计划）。
		const effective = withRefDefaults(inputs.plan, secretValues);
		const declarations = effective.main.entry.params;
		const triggerPreset = inputs.presets[0];
		const applied = applyPreset(request, declarations, triggerPreset);
		if (!applied.ok) return applied;
		const referenced = await resolveSecretRefs(
			tx,
			orchestration.projectId,
			request,
			declarations,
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
			const list = boundList(
				lost,
				([param, name]) => `这个项目里没有密钥 ${name}（参数 ${param} 的默认值引用它）`,
				([param, secret]) => ({ param, secret }),
			);
			return reject(400, "secret_not_found", list.message, list.details);
		}
		const secretRefs = { ...defaultRefs, ...applied.refs, ...(request.secret_refs ?? {}) };
		// 请求里 secret 参数（含所选运行预设里引用项目密钥、按 secret 对待的普通参数）的值是读取接口打的码 ******：
		// 它不是值，不能当成值传给节点（哪怕是临时覆盖预设里的参数也一样）。
		const placeholderDeclarations = triggerPreset
			? withPresetSecrets(effective, triggerPreset.secrets).main.entry.params
			: declarations;
		const placeholders = placeholderParams(placeholderDeclarations, request.params);
		if (placeholders.length > 0) {
			const describe = (name: string) =>
				`参数 ${name} 的值是 ${SECRET_MASK}：这是读取时给 secret 参数打的码，不是值。不传这个参数就用默认值，要用别的值就传真正的值`;
			const list = boundList(placeholders, describe, describe);
			return reject(400, "invalid_params", list.message, list.details);
		}
		const filled = fillParams(declarations, provided);
		if ("errors" in filled) {
			const list = boundList(filled.errors, (error) => error);
			return reject(400, "invalid_params", list.message, list.details);
		}
		const { presetName, presetParams, presetOverriddenParams } = applied.runPreset;
		const overridden = new Set(presetOverriddenParams ?? []);
		const keptPresetParams = new Set((presetParams ?? []).filter((name) => !overridden.has(name)));
		const checkedPlan = withPresetSecrets(effective, new Set(Object.keys(secretRefs)));
		const paramProblems = await checks.paramsCheck(
			tx,
			orchestration.projectId,
			version.document,
			// 这次运行用的计划，引用了项目密钥的参数（预设里沿用的和请求里的）在检查里同样是 secret：说明不回显它们的值，大小也算上。
			checkedPlan,
			filled.params,
			{
				preset: presetName === null ? null : { name: presetName, params: keptPresetParams },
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
			version: { id: version.id, document: version.document },
			plan,
			params: filled.params,
			runPreset: applied.runPreset,
			secretRefs,
		};
	};
}
