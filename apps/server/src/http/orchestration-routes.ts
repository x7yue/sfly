import { orchestrationsApi, SCOPE_LABELS, unsafeNameProblem } from "@sfly/schema";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
	ACCESS_NOT_FOUND_MESSAGE,
	type Access,
	noteAdminDone,
	PUBLIC_WRITE_DENIED,
} from "../auth/access-result.js";
import { routeKey } from "../auth/access-rules.js";
import type { AccessStore } from "../auth/access-store.js";
import type { Db } from "../db/database.js";
import { runNotificationBotWarnings } from "../feishu/bot-checks.js";
import type { CheckedEdit } from "../orchestrations/edit-check.js";
import { listOrchestrationSummaries } from "../orchestrations/orchestration-list.js";
import {
	type CheckVersionResult,
	DocumentRejected,
	NAME_TAKEN,
	type OrchestrationStore,
	type SaveVersionResult,
	STALE,
} from "../orchestrations/orchestration-store.js";
import { type PreparedEdits, prepareEdits } from "../orchestrations/scenario-edits.js";
import { describeSecretDefaultProblem } from "../orchestrations/secret-defaults.js";
import {
	checkedWarnings,
	savedWarnings,
	versionDiff,
	versionDiffFrom,
	versionWarnings,
} from "../orchestrations/version-check.js";
import { SecretsGone } from "../presets/preset-store.js";
import {
	DEFAULT_PROJECT,
	PUBLIC_PROJECT,
	parseProjectId,
	pathProject,
} from "../projects/project-id.js";
import type { ProjectMembership } from "../projects/project-members.js";
import { secretNamesIn } from "../secrets/project-secrets.js";
import { isUuid } from "../util/uuid.js";
import { actorOf } from "./actor.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

const notFound = (reply: FastifyReply) =>
	sendError(reply, 404, "not_found", "orchestration not found");

/** 409 `version_conflict`，没有 details。 */
const versionConflict = (reply: FastifyReply) =>
	sendError(reply, 409, "version_conflict", "版本冲突");

/** 文档在哪里：`invalid_document` 的位置接在它后面（{@link registerOrchestrationRoutes} 里的 `rejectDocument`）。 */
type DocumentAt = readonly string[];
/** 文档在请求体里（保存、检查）。 */
const IN_BODY: DocumentAt = ["body", "document"];
/** 文档是控制面得出的（局部编辑之后的、恢复的旧版本、复制的最新版本）。 */
const DERIVED: DocumentAt = ["document"];

/**
 * 场景与场景版本：新建、改名称、说明、运行通知设置和关注项、归档与恢复、复制、场景列表（契约见 @sfly/schema 的
 * orchestrationsApi）；保存（追加）版本、查询版本。版本不可修改，场景不物理删除。
 * 列表和新建的项目从路径取（`/projects/:project/orchestrations`，#488）；按 ID 定位的从场景得出。
 */
export function registerOrchestrationRoutes(
	app: FastifyInstance,
	{
		db,
		orchestrations,
		membership,
		accessStore,
	}: {
		db: Db;
		orchestrations: OrchestrationStore;
		membership: ProjectMembership;
		accessStore: Pick<AccessStore, "user">;
	},
): void {
	/**
	 * 复制到目标项目时，调用方在目标项目里能不能建场景（#930）：访问检查只能按定位到的源场景所在的（源）项目检查，
	 * 目标项目在请求体里，读到它之后在这里判。和访问检查同一套算法：项目令牌只能在它自己的项目里写；有用户的凭据按
	 * {@link ProjectMembership.listFor}（用户此刻的范围 × 令牌的范围；限定了项目的令牌只列出那一个）要「编辑」，
	 * 看不到目标项目（不存在、不是成员、凭据限定在别的项目）一律 `not_found`；公共项目只有平台管理员能写（ADR 0029）。
	 */
	const mayWriteProject = async (
		access: Access,
		target: string,
	): Promise<"ok" | "not_found" | "forbidden" | "public_denied"> => {
		const canEdit = access.scopes.includes("edit");
		if (access.credential === "project") {
			return target === access.project ? (canEdit ? "ok" : "forbidden") : "not_found";
		}
		if (target === access.project) return canEdit ? "ok" : "forbidden";
		const user = access.userId === null ? undefined : await accessStore.user(access.userId);
		if (!user) return "not_found";
		const entry = (
			await membership.listFor({
				user: { id: user.id, isPlatformAdmin: user.isPlatformAdmin },
				tokenId: access.tokenId,
			})
		).find((project) => project.id === target);
		if (!entry) return "not_found";
		// 走到这里的不是项目令牌（上面已经返回）：公共项目只认平台管理员本人的登录或个人令牌。
		if (target === PUBLIC_PROJECT && !user.isPlatformAdmin) return "public_denied";
		return entry.scopes.includes("edit") ? "ok" : "forbidden";
	};
	/**
	 * 保存和检查共有的拒绝：编辑起点过期（409）、secret 参数的写法不对（400，写了默认值等）、文档不能成为新版本（400
	 * `invalid_document`）。检查和保存走同一段，同一份请求体得到同样的错误。带 `strict` 保存时新带进来了警告：400 `strict_warnings`，
	 * details 是检查的结果。`documentAt` 见 {@link rejectDocument}。
	 */
	const rejectVersion = (
		reply: FastifyReply,
		result: Exclude<SaveVersionResult | CheckVersionResult, { kind: "checked" | "saved" }>,
		baseVersion: number | undefined,
		documentAt: DocumentAt,
	): FastifyReply => {
		if (result.kind === "not_found") return notFound(reply);
		if (result.kind === "strict_rejected") {
			const count = result.check.warnings.filter((w) => !w.existing).length;
			return sendError(
				reply,
				400,
				"strict_warnings",
				`这次改动新带进来了 ${count} 条警告，strict 时不保存`,
				result.check,
			);
		}
		if (result.kind === "conflict") {
			return sendError(
				reply,
				409,
				"version_conflict",
				result.head
					? `version ${result.head.number} was saved by ${result.head.author} after version ${baseVersion}`
					: `orchestration has no version ${baseVersion}`,
				{ base_version: baseVersion, head: result.head },
			);
		}
		if (result.kind === "invalid_document") return rejectDocument(reply, result.issues, documentAt);
		return sendError(
			reply,
			400,
			"secret_param_default",
			result.problems.map(describeSecretDefaultProblem).join("；"),
			result.problems,
		);
	};

	/**
	 * 文档不能成为新版本（新写的名字过不了名字的那张表、入口参数叫 `__proto__`）：400 `invalid_document`，details 和请求校验失败时同一种格式。
	 * 检查给出的位置从文档算起（`nodes.0.params.0.name`），这里接上文档在哪里（#921），和同一个接口里别的 `invalid_document` 一样：
	 * 文档在请求体里（保存、检查）从 `body.document` 起算，和请求校验一样；文档是控制面得出的（局部编辑、恢复、复制）从 `document` 起算，
	 * 和局部编辑之后的文档不合法时一样。
	 */
	const rejectDocument = (
		reply: FastifyReply,
		issues: DocumentRejected["issues"],
		documentAt: DocumentAt,
	) =>
		sendError(
			reply,
			400,
			"invalid_document",
			issues.map((issue) => issue.message).join("；"),
			issues.map((issue) => ({ code: "custom", ...issue, path: [...documentAt, ...issue.path] })),
		);

	contractRoute(app, orchestrationsApi.create, async ({ params, body }, reply, raw) => {
		const nameIssue = unsafeNameProblem("场景的名称", body.name);
		if (nameIssue) return sendError(reply, 400, "invalid_request", nameIssue);
		const created = await orchestrations.create(pathProject(params), body.name, body.description);
		await noteAdminDone(raw.access, () => ({
			kind: "scenario_created",
			scenario_id: created.id,
			name: created.name,
		}));
		return reply.code(201).send(created);
	});

	contractRoute(app, orchestrationsApi.list, ({ params, query }) =>
		listOrchestrationSummaries(db, pathProject(params), query),
	);

	contractRoute(app, orchestrationsApi.head, async ({ params }, reply) => {
		const head = isUuid(params.id) ? await orchestrations.head(params.id) : undefined;
		return head ?? notFound(reply);
	});

	contractRoute(app, orchestrationsApi.copy, async ({ params, body }, reply, raw) => {
		const nameIssue = unsafeNameProblem("场景的名称", body.name);
		if (nameIssue) return sendError(reply, 400, "invalid_request", nameIssue);
		const actor = actorOf(raw);
		const access = raw.access;
		// 目标项目：不写时是源场景所在的项目（访问检查按源场景定位出来的项目）。请求体已经按契约校验过项目标识。
		const target = body.project === undefined ? access?.project : parseProjectId(body.project);
		if (!access || !target) return notFound(reply);
		const verdict = await mayWriteProject(access, target);
		if (verdict === "not_found") {
			return sendError(reply, 404, "not_found", ACCESS_NOT_FOUND_MESSAGE);
		}
		if (verdict === "public_denied") return sendError(reply, 403, "forbidden", PUBLIC_WRITE_DENIED);
		if (verdict === "forbidden") {
			return sendError(
				reply,
				403,
				"forbidden",
				`缺少「${SCOPE_LABELS.edit}」范围：${routeKey(orchestrationsApi.copy)} 需要它，目标项目 ${target} 里复制场景要「编辑」`,
			);
		}
		const copied = isUuid(params.id)
			? await orchestrations.copy(params.id, body.name, actor, target)
			: undefined;
		if (!copied) return notFound(reply);
		if (copied === STALE) return versionConflict(reply);
		if (copied === NAME_TAKEN) {
			return sendError(reply, 409, "name_taken", `目标项目 ${target} 里已经有同名的场景`);
		}
		if (copied instanceof SecretsGone) {
			return sendError(reply, 409, "secret_not_found", copied.message, { secrets: copied.names });
		}
		if (copied instanceof DocumentRejected) return rejectDocument(reply, copied.issues, DERIVED);
		await noteAdminDone(raw.access, async () => {
			const source = await orchestrations.get(params.id);
			return {
				kind: "scenario_copied",
				scenario_id: params.id,
				name: source?.name ?? params.id,
				copy_id: copied.id,
				copy_name: copied.name,
				// 记录写在源项目（一条请求一条记录），副本可能在别的项目：写上副本所在的项目，链接才拼得对（#930）。
				copy_project: target,
			};
		});
		// 第 1 版是源场景最新版本的原样复制，不过保存时的检查：问题（升级前存下的超限的超时、排队超时……）在警告里带出来。
		// 复制已经完成：专供警告的读取（第 1 版、场景所在的项目、项目的密钥名）和警告的计算一起包住，读不到时警告留空。
		const warnings =
			copied.head_version > 0
				? await savedWarnings(raw.log, async () => {
						const first = await orchestrations.getVersion(copied.id, 1);
						if (!first) return [];
						const project = (await orchestrations.projectOf(copied.id)) ?? DEFAULT_PROJECT;
						// 保存时的警告按副本所在的项目算（#930）：Agent、节点包、飞书机器人、项目密钥都在那个项目里解析。
						return [
							...(await versionWarnings(
								db,
								project,
								copied.id,
								first.document,
								undefined,
								await secretNamesIn(db, project),
							)),
							...(await runNotificationBotWarnings(db, project, copied.run_notification.bot)),
						];
					})
				: [];
		return reply.code(201).send({ ...copied, warnings });
	});

	contractRoute(app, orchestrationsApi.get, async ({ params }, reply) => {
		const found = isUuid(params.id) ? await orchestrations.get(params.id) : undefined;
		return found ?? notFound(reply);
	});

	// 关注项不合格时的错误码见契约的 update（focus_items_limit / focus_item_duplicate / focus_item_unknown_chart）。
	contractRoute(app, orchestrationsApi.update, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		const result = isUuid(params.id)
			? await orchestrations.update(params.id, body, actor)
			: ({ kind: "not_found" } as const);
		if (result.kind === "not_found") return notFound(reply);
		if (result.kind === "rejected") {
			const { code, message, details } = result.rejection;
			return sendError(reply, 400, code, message, details);
		}
		const { orchestration: updated, changed, previousName } = result;
		// 只记实际变了的几项；写的和原来一样（全没变）的不算做了什么。
		await noteAdminDone(raw.access, () =>
			changed.length === 0
				? undefined
				: {
						kind: "scenario_updated",
						scenario_id: params.id,
						name: updated.name,
						from_name: changed.includes("name") ? previousName : null,
						changed,
					},
		);
		const project = (await orchestrations.projectOf(params.id)) ?? DEFAULT_PROJECT;
		const bot = updated.run_notification.bot;
		return {
			...updated,
			warnings: await runNotificationBotWarnings(db, project, bot),
		};
	});

	contractRoute(app, orchestrationsApi.archive, async ({ params }, reply, raw) => {
		if (!isUuid(params.id)) return notFound(reply);
		const result = await orchestrations.archive(params.id);
		if (result.kind === "not_found") return notFound(reply);
		if (result.kind === "running") {
			return sendError(
				reply,
				409,
				"run_in_progress",
				`场景还有 ${result.count} 个运行中的运行，结束或取消后才能归档`,
				{ running: result.count },
			);
		}
		const archived = result.orchestration;
		// 已归档的再归档（什么都没改）不算做了什么。
		await noteAdminDone(raw.access, () =>
			result.changed
				? { kind: "scenario_archived", scenario_id: archived.id, name: archived.name }
				: undefined,
		);
		return archived;
	});

	contractRoute(app, orchestrationsApi.unarchive, async ({ params }, reply, raw) => {
		const result = isUuid(params.id) ? await orchestrations.unarchive(params.id) : undefined;
		if (!result) return notFound(reply);
		const restored = result.orchestration;
		// 没有归档的再恢复（什么都没改）不算做了什么。
		await noteAdminDone(raw.access, () =>
			result.changed
				? { kind: "scenario_unarchived", scenario_id: restored.id, name: restored.name }
				: undefined,
		);
		return restored;
	});

	/**
	 * 平台管理员存出了一个新版本：记下场景名和版本号（#1089；场景名只在这时多读一次）。保存版本（`versions`）、
	 * 按操作改（`edits`，#1114）、恢复历史版本（`restore`，也是追加一个新版本）三处都经这里，「平台管理员的操作」里写法一样。
	 */
	const noteVersionSaved = (raw: FastifyRequest, id: string, version: number) =>
		noteAdminDone(raw.access, async () => {
			const scenario = await orchestrations.get(id);
			return scenario === undefined
				? undefined
				: { kind: "scenario_version_saved", scenario_id: id, name: scenario.name, version };
		});

	// 缺 base_version、文档不合法时的错误码见契约的 requestError（base_version_required / invalid_document）。
	contractRoute(app, orchestrationsApi.saveVersion, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		const result = isUuid(params.id)
			? await orchestrations.saveVersion(params.id, body.document, actor, body.base_version, {
					strict: body.strict === true,
				})
			: ({ kind: "not_found" } as const);
		if (result.kind !== "saved") return rejectVersion(reply, result, body.base_version, IN_BODY);
		const saved = result.version;
		await noteVersionSaved(raw, params.id, saved.number);
		// 结构、包版本锁定和引用的问题，以及会让运行预设失效的改动，只产生警告，不阻止保存
		// （docs/SEMANTICS.md §1.2、§2.4、§6）。先设状态码再返回响应：响应在类型上受契约约束。
		reply.code(201);
		const warnings = await savedWarnings(raw.log, async () => {
			const project = (await orchestrations.projectOf(params.id)) ?? DEFAULT_PROJECT;
			return versionWarnings(
				db,
				project,
				params.id,
				saved.document,
				result.previous,
				await secretNamesIn(db, project),
			);
		});
		return { ...saved, warnings };
	});

	// 检查 = 保存的同一段校验，不追加版本（#424）。错误码与保存相同，见契约的 check。
	contractRoute(app, orchestrationsApi.check, async ({ params, body }, reply) => {
		const result = isUuid(params.id)
			? await orchestrations.checkVersion(params.id, body.document, body.base_version)
			: ({ kind: "not_found" } as const);
		if (result.kind !== "checked") return rejectVersion(reply, result, body.base_version, IN_BODY);
		return result.check;
	});

	// 局部编辑（#470）：操作作用在最新版本上，之后和整份文档保存、检查走同一条路。错误码见契约的 edit。
	const rejectEdits = (
		reply: FastifyReply,
		prepared: Exclude<PreparedEdits, { kind: "edited" }>,
		baseVersion: number | undefined,
	): FastifyReply => {
		switch (prepared.kind) {
			case "invalid_operation":
				return sendError(
					reply,
					400,
					"invalid_operation",
					prepared.problem.message,
					prepared.problem,
				);
			case "invalid_document":
				return sendError(reply, 400, "invalid_document", prepared.message, prepared.issues);
			default:
				return rejectVersion(reply, prepared, baseVersion, DERIVED);
		}
	};
	const editsOf = (id: string, operations: Parameters<typeof prepareEdits>[3], base?: number) =>
		isUuid(id)
			? prepareEdits(db, orchestrations, id, operations, base)
			: Promise.resolve({ kind: "not_found" } as const);

	contractRoute(app, orchestrationsApi.edit, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		const prepared = await editsOf(params.id, body.operations, body.base_version);
		if (prepared.kind !== "edited") return rejectEdits(reply, prepared, body.base_version);
		// 结果和最新版本相同：不存出新版本，返回当前版本（检查走和保存同一段代码，警告和差异与保存时一样）。
		// 有改动时，这一步放行的文档、大小检查的凭证、最新版本的静态检查和差异的起点留着（`checked`），保存和算响应接着用：
		// 同一份东西在一个请求里只算一次（#1383）。
		let checked: CheckedEdit | undefined;
		if (prepared.head) {
			const check = await orchestrations.checkEdit(
				params.id,
				prepared.document,
				prepared.head,
				raw.log,
			);
			if (check.kind === "unchanged") {
				return { ...prepared.head, ...check.check, unchanged: true as const };
			}
			if (check.kind !== "changed") return rejectVersion(reply, check, prepared.base, DERIVED);
			checked = check.edit;
		}
		const result = await orchestrations.saveVersion(
			params.id,
			checked?.document ?? prepared.document,
			actor,
			prepared.base,
			checked ? { cleared: checked.cleared } : {},
		);
		if (result.kind !== "saved") return rejectVersion(reply, result, prepared.base, DERIVED);
		const saved = result.version;
		await noteVersionSaved(raw, params.id, saved.number);
		reply.code(201);
		// 版本已经存下：警告和读它要用的项目、密钥名一起包住，算不出来时警告留空；差异照常返回。
		const warnings = await savedWarnings(raw.log, async () => {
			const project = (await orchestrations.projectOf(params.id)) ?? DEFAULT_PROJECT;
			return checkedWarnings(
				db,
				project,
				params.id,
				saved.document,
				result.previous,
				await secretNamesIn(db, project),
				// 提交之前对着同一个上一版本算好的那一半；没算出来（或还没有版本）时这里照常重算。
				checked?.previousStatic,
			);
		});
		const diffFrom = checked?.diffFrom ?? versionDiffFrom(prepared.before);
		return { ...saved, warnings, diff: diffFrom(saved.document) };
	});

	contractRoute(app, orchestrationsApi.checkEdits, async ({ params, body }, reply) => {
		const prepared = await editsOf(params.id, body.operations, body.base_version);
		if (prepared.kind !== "edited") return rejectEdits(reply, prepared, body.base_version);
		const result = await orchestrations.checkVersion(
			params.id,
			prepared.document,
			prepared.base,
			prepared.head,
		);
		if (result.kind !== "checked") return rejectVersion(reply, result, prepared.base, DERIVED);
		return result.check;
	});

	contractRoute(app, orchestrationsApi.versions, async ({ params }, reply) => {
		const versions = isUuid(params.id) ? await orchestrations.listVersions(params.id) : undefined;
		return versions ? { versions } : notFound(reply);
	});

	const versionNotFound = (reply: FastifyReply) =>
		sendError(reply, 404, "not_found", "orchestration version not found");

	// 恢复历史版本 = 用旧内容追加一个新版本（docs/ARCHITECTURE.md §6.4）。
	contractRoute(app, orchestrationsApi.restoreVersion, async ({ params }, reply, raw) => {
		const actor = actorOf(raw);
		const number = Number(params.number);
		const restored =
			isUuid(params.id) && Number.isInteger(number)
				? await orchestrations.restoreVersion(params.id, number, actor)
				: undefined;
		if (!restored) return versionNotFound(reply);
		if (restored === STALE) return versionConflict(reply);
		if (restored instanceof DocumentRejected)
			return rejectDocument(reply, restored.issues, DERIVED);
		const { version, previous } = restored;
		await noteVersionSaved(raw, params.id, version.number);
		const warnings = await savedWarnings(raw.log, async () => {
			const project = (await orchestrations.projectOf(params.id)) ?? DEFAULT_PROJECT;
			return versionWarnings(
				db,
				project,
				params.id,
				version.document,
				previous,
				await secretNamesIn(db, project),
			);
		});
		return reply.code(201).send({ ...version, warnings });
	});

	contractRoute(app, orchestrationsApi.version, async ({ params }, reply) => {
		const number = Number(params.number);
		const found =
			isUuid(params.id) && Number.isInteger(number)
				? await orchestrations.getVersion(params.id, number)
				: undefined;
		return found ?? versionNotFound(reply);
	});

	// 对比两个版本（#424）：a、b 都要是存在的版本，否则 404（和读一个版本一样，不是整数也是 404）。
	contractRoute(app, orchestrationsApi.versionDiff, async ({ params }, reply) => {
		const [a, b] = [Number(params.a), Number(params.b)];
		if (!isUuid(params.id) || !Number.isInteger(a) || !Number.isInteger(b)) {
			return versionNotFound(reply);
		}
		const before = await orchestrations.getVersion(params.id, a);
		const after = before && (await orchestrations.getVersion(params.id, b));
		if (!before || !after) return versionNotFound(reply);
		return { diff: versionDiff(before.document, after.document) };
	});
}
