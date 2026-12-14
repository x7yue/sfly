import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ResolveBudget } from "@sfly/orchestration";
import {
	type ParamDeclaration,
	type PresetChanges,
	type PresetParamInput,
	type PresetView,
	type StoredOrchestrationDocument,
	unsafeNameProblem,
} from "@sfly/schema";
import { and, asc, eq } from "drizzle-orm";
import type { Actor } from "../actor.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { orchestrations, orchestrationVersions, runPresets } from "../db/schema.js";
import { limitWriteLockWait } from "../db/write-waits.js";
import { planRun } from "../engine/chain.js";
import type { ProjectId } from "../projects/project-id.js";
import type { PreflightProblem } from "../runs/preflight.js";
import { TRIGGER_RESOLVE_TOTAL_BYTES } from "../runs/resolve-limits.js";
import { secretSizeOfTrigger, secretSizeSecretNames } from "../runs/secret-size-preflight.js";
import { lockSecrets, type ProjectSecrets } from "../secrets/project-secrets.js";
import { checkPresetParams, type PresetIssue } from "./preset-input.js";
import { entryParams, presetRefs } from "./preset-validity.js";
import { type PresetRow, toPresetView } from "./preset-view.js";

/** 404 `preset_not_found`：预设不存在，或者不属于这个场景。触发准入（runs/trigger-admission.ts）和预设的接口共用同一条。 */
export const PRESET_NOT_FOUND = {
	status: 404,
	code: "preset_not_found",
	message: "这个场景没有这个运行预设",
} as const;

/** 预设的写入没有成功的原因；`not_found` 是场景或预设不存在（预设不属于这个场景也算）。 */
export type PresetRejection =
	| { kind: "not_found" }
	| { kind: "invalid"; issues: PresetIssue[] }
	| { kind: "name_taken" };

/**
 * 新起的预设名称过名字的那张表（#714，和令牌的名称同一个判断）：不合格时是 `invalid`，问题指着 `name`。修改时只在名字改了才查
 * （调用方传 `current`）：带着和现在一样的旧名字照样能改别的项。
 */
function nameRejection(name: string, current?: string): PresetRejection | undefined {
	if (name === current) return undefined;
	const message = unsafeNameProblem("运行预设的名称", name);
	return message === undefined
		? undefined
		: { kind: "invalid", issues: [{ code: "custom", path: ["name"], message }] };
}

export type CreatePresetResult = { kind: "created"; preset: PresetView } | PresetRejection;
/**
 * `previousName` 是改之前的名称（「平台管理员的操作」写改名用）；`changed`：名称、说明或预设参数和原来比确实变了
 * （写的和原来一样的照样成功，「平台管理员的操作」不记）。
 */
export type UpdatePresetResult =
	| { kind: "updated"; preset: PresetView; previousName: string; changed: boolean }
	| PresetRejection;
/** `sourceName` 是源预设的名称。 */
export type CopyPresetResult =
	| { kind: "copied"; preset: PresetView; sourceName: string }
	| PresetRejection;

/**
 * 写事务里做完了、要接着算视图的东西：写进去的那一行，和写那一刻的场景最新版本（{@link lockedHead}）。
 * 视图里的提示在事务外算（{@link PresetStore.#view}）：解密密钥、跑预检都不占着写锁。
 */
type Written = {
	kind: "written";
	head: {
		project: ProjectId;
		document?: StoredOrchestrationDocument;
		declarations: ParamDeclaration[];
	};
	row: PresetRow;
};

/**
 * 场景最新版本的文档和入口节点的参数声明；还没有版本时 undefined。预设视图的提示（#702）要按这份文档算出计划。
 */
async function headVersion(
	tx: Tx | Db,
	orchestration: Pick<typeof orchestrations.$inferSelect, "id" | "headVersion">,
): Promise<
	{ document: StoredOrchestrationDocument; declarations: ParamDeclaration[] } | undefined
> {
	if (orchestration.headVersion === 0) return undefined;
	const [version] = await tx
		.select({ document: orchestrationVersions.document })
		.from(orchestrationVersions)
		.where(
			and(
				eq(orchestrationVersions.orchestrationId, orchestration.id),
				eq(orchestrationVersions.number, orchestration.headVersion),
			),
		);
	return version
		? { document: version.document, declarations: entryParams(version.document) }
		: undefined;
}

/** 场景最新版本入口节点的参数声明；还没有版本时为空。 */
export async function headDeclarations(
	tx: Tx | Db,
	orchestration: Pick<typeof orchestrations.$inferSelect, "id" | "headVersion">,
): Promise<ParamDeclaration[]> {
	return (await headVersion(tx, orchestration))?.declarations ?? [];
}

/**
 * 一个场景的运行预设；不存在或不属于这个场景时为 undefined。触发在自己的事务里用它读预设；
 * `lock` 给预设行加排他锁，修改它的事务用，同时修改同一个预设的请求依次执行。
 */
export async function findPreset(
	tx: Tx | Db,
	orchestrationId: string,
	presetId: string,
	{ lock = false }: { lock?: boolean } = {},
): Promise<PresetRow | undefined> {
	const query = tx
		.select()
		.from(runPresets)
		.where(and(eq(runPresets.id, presetId), eq(runPresets.orchestrationId, orchestrationId)));
	const [row] = await (lock ? query.for("update") : query);
	return row;
}

/**
 * 加共享锁读场景（它所在的项目）和它最新版本的文档、入口参数声明，与保存版本（加排他锁）互斥：预设对照的就是写入那一刻的最新版本。
 * 场景不存在时返回 undefined；还没有版本时 `document` 为 undefined（新建预设这时本来就会被拒绝）。
 */
async function lockedHead(
	tx: Tx,
	orchestrationId: string,
): Promise<
	| { project: ProjectId; document?: StoredOrchestrationDocument; declarations: ParamDeclaration[] }
	| undefined
> {
	const [orchestration] = await tx
		.select()
		.from(orchestrations)
		.where(eq(orchestrations.id, orchestrationId))
		.for("share");
	if (!orchestration) return undefined;
	const head = await headVersion(tx, orchestration);
	return {
		project: orchestration.projectId,
		document: head?.document,
		declarations: head?.declarations ?? [],
	};
}

/** 名称在场景内唯一（`run_presets_name`）：已有别的预设用了这个名称时，写入违反唯一约束。 */
function isNameTaken(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const { code, constraint } = e as { code?: unknown; constraint?: unknown };
		if (code === "23505" && constraint === "run_presets_name") return true;
	}
	return false;
}

type PresetFields = Pick<
	typeof runPresets.$inferInsert,
	"name" | "description" | "values" | "secretRefs"
>;

/** 一个新预设的行：新的 ID，创建时间和最后修改时间是这一次写入，最后修改人是写入的人。新建、复制预设和复制场景共用。 */
function newPresetRow(
	orchestrationId: string,
	fields: PresetFields,
	actor: Actor,
	now: Date,
): typeof runPresets.$inferInsert {
	return {
		id: randomUUID(),
		orchestrationId,
		name: fields.name,
		description: fields.description,
		values: fields.values,
		secretRefs: fields.secretRefs,
		createdAt: now,
		updatedAt: now,
		updatedBy: actor.name,
		updatedByUserId: actor.userId,
	};
}

/** 插入一个预设；名称已被场景里的另一个预设占用时返回 undefined。 */
async function insertPreset(
	tx: Tx,
	preset: typeof runPresets.$inferInsert,
): Promise<PresetRow | undefined> {
	const [row] = await tx
		.insert(runPresets)
		.values(preset)
		.onConflictDoNothing({ target: [runPresets.orchestrationId, runPresets.name] })
		.returning();
	return row;
}

/**
 * 复制场景时在同一个事务里复制全部预设（ADR 0024）：新的 ID，名称、说明、值和对项目密钥的引用不变，最后修改人记为复制的人。
 * 副本可能在另一个项目里（#930）：预设引用的是密钥的名字，值的解析在触发时按副本所在的项目做，值不跟着复制。
 * 预设对照最新版本的入口参数，新场景的最新版本就是源场景的最新版本。
 */
export async function copyPresets(
	tx: Tx,
	project: ProjectId,
	sourceId: string,
	targetId: string,
	actor: Actor,
	now: Date,
): Promise<void> {
	const rows = await tx.select().from(runPresets).where(eq(runPresets.orchestrationId, sourceId));
	if (rows.length === 0) return;
	// 引用的密钥加共享锁，和删除密钥互斥（{@link lockSecrets}）：读到源预设之后密钥刚被删掉时不复制，免得副本里留下没有的密钥。
	const gone = await lockSecrets(
		tx,
		project,
		rows.flatMap((row) => Object.values(presetRefs(row))),
	);
	if (gone.length > 0) throw new SecretsGone(gone);
	await tx.insert(runPresets).values(rows.map((row) => newPresetRow(targetId, row, actor, now)));
}

/** 复制场景时，源预设引用的项目密钥刚被删掉（{@link copyPresets}）：整个复制不做，重新复制就是复制源场景现在的预设。 */
export class SecretsGone extends Error {
	constructor(readonly names: string[]) {
		super(`运行预设引用的项目密钥 ${names.join("、")} 刚被删除，没有复制：请重新复制`);
	}
}

/**
 * 运行预设的存取（ADR 0024）：预设是场景的设置，不属于版本；视图对照场景最新版本的入口参数。
 * 后保存的覆盖先保存的，不做乐观锁，只记下最后修改人和时间。
 */
export class PresetStore {
	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			/** `values` 用来算预设视图的提示（#702）：只解密预设和默认值引用的密钥。 */
			secrets: Pick<ProjectSecrets, "missing" | "values">;
		},
	) {}

	/**
	 * 检查预设参数（{@link checkPresetParams}），再查引用的项目密钥在不在场景所在的项目里（加共享锁，删除密钥要等这个事务结束）。
	 * 没有的密钥指到请求里引用它的那一项。
	 */
	async #checked(
		tx: Tx,
		head: { project: ProjectId; declarations: ParamDeclaration[] },
		params: readonly PresetParamInput[],
		updating: boolean,
	): Promise<
		| { values: Record<string, unknown>; secretRefs: Record<string, string> }
		| { issues: PresetIssue[] }
	> {
		const checked = checkPresetParams(params, head.declarations, updating);
		if ("issues" in checked) return checked;
		const missing = new Set(
			await this.deps.secrets.missing(tx, head.project, Object.values(checked.secretRefs)),
		);
		const issues: PresetIssue[] = params.flatMap((param, i) =>
			param.secret_ref !== undefined && missing.has(param.secret_ref)
				? [
						{
							code: "custom" as const,
							path: ["body", "params", i, "secret_ref"],
							message: `这个项目里没有密钥 ${param.secret_ref}（参数 ${param.name} 引用它）`,
						},
					]
				: [],
		);
		return issues.length > 0 ? { issues } : checked;
	}

	/** 写事务的第一条语句（{@link limitWriteLockWait}）：别的写没有做完时，这一次请求回滚。 */
	#limitLockWait(tx: Tx): Promise<void> {
		return limitWriteLockWait(this.deps.db, tx);
	}

	/** 场景的运行预设的原始行，按名称排序。 */
	async #rows(orchestrationId: string): Promise<PresetRow[]> {
		return this.deps.db
			.select()
			.from(runPresets)
			.where(eq(runPresets.orchestrationId, orchestrationId))
			.orderBy(asc(runPresets.name));
	}

	/**
	 * 每个预设视图要带上的提示（#702）：用这个预设触发（其余参数取默认值）时，secret 参数的值合计太大，会被拒绝。
	 * 判断和预检、触发时是同一个（`secretSizeOfTrigger` → `secretSizePreflight`，同一个 `ResolveBudget`），不阻断保存和使用。
	 * 只解密预设和默认值引用的密钥（{@link secretSizeSecretNames}；没有引用时不查库）；场景结构有问题、计划算不出来时不检查：
	 * 预检已经指出那些问题。预设很多时和预检一样只算前几个（`secretSizePreflight` 自己的上限）。
	 */
	async #secretSizeWarnings(
		db: Db | Tx,
		project: ProjectId,
		document: StoredOrchestrationDocument | undefined,
		rows: readonly PresetRow[],
	): Promise<Map<string, PreflightProblem[]>> {
		if (!document || rows.length === 0) return new Map();
		const plan = planRun(document);
		if ("errors" in plan) return new Map();
		const secretValues = await this.deps.secrets.values(
			db,
			project,
			secretSizeSecretNames(plan, rows),
		);
		const { byPreset } = await secretSizeOfTrigger(
			{ plan, rows, secretValues },
			new ResolveBudget(TRIGGER_RESOLVE_TOTAL_BYTES),
		);
		return byPreset;
	}

	/** 写完之后的预设视图：先算提示（#702，事务外），再拼视图。 */
	async #view(written: Written): Promise<PresetView> {
		const warnings = await this.#secretSizeWarnings(
			this.deps.db,
			written.head.project,
			written.head.document,
			[written.row],
		);
		return toPresetView(written.row, written.head.declarations, warnings.get(written.row.id) ?? []);
	}

	/** 场景的运行预设，按名称排序，对照给出的入口参数声明（预检传入它这次检查用的最新版本）。 */
	async viewsFor(
		orchestrationId: string,
		declarations: readonly ParamDeclaration[],
		warnings: ReadonlyMap<string, PreflightProblem[]> = new Map(),
	): Promise<PresetView[]> {
		const rows = await this.#rows(orchestrationId);
		return rows.map((row) => toPresetView(row, declarations, warnings.get(row.id) ?? []));
	}

	/** 场景的运行预设，对照最新版本，带上用它触发的提示（#702）；场景不存在时返回 undefined。 */
	async list(orchestrationId: string): Promise<PresetView[] | undefined> {
		const [orchestration] = await this.deps.db
			.select()
			.from(orchestrations)
			.where(eq(orchestrations.id, orchestrationId));
		if (!orchestration) return undefined;
		// 一次读场景最新版本、一次读全部预设，提示按这一份算一次（预设很多时不能每个各查一遍）。
		const head = await headVersion(this.deps.db, orchestration);
		const rows = await this.#rows(orchestrationId);
		const warnings = await this.#secretSizeWarnings(
			this.deps.db,
			orchestration.projectId,
			head?.document,
			rows,
		);
		return rows.map((row) =>
			toPresetView(row, head?.declarations ?? [], warnings.get(row.id) ?? []),
		);
	}

	/**
	 * 新建运行预设：对照最新版本检查预设参数（{@link checkPresetParams}），名称在场景内唯一。
	 * 检查用的就是写入那一刻的最新版本（{@link lockedHead}）。
	 */
	async create(
		orchestrationId: string,
		input: { name: string; description: string; params: readonly PresetParamInput[] },
		actor: Actor,
	): Promise<CreatePresetResult> {
		const written = await this.deps.db.transaction(
			async (tx): Promise<Written | PresetRejection> => {
				await this.#limitLockWait(tx);
				const head = await lockedHead(tx, orchestrationId);
				if (!head) return { kind: "not_found" };
				const badName = nameRejection(input.name);
				if (badName) return badName;
				const checked = await this.#checked(tx, head, input.params, false);
				if ("issues" in checked) return { kind: "invalid", issues: checked.issues };
				const fields = {
					name: input.name,
					description: input.description,
					values: checked.values,
					secretRefs: checked.secretRefs,
				};
				const row = await insertPreset(
					tx,
					newPresetRow(orchestrationId, fields, actor, this.deps.clock.now()),
				);
				if (!row) return { kind: "name_taken" };
				return { kind: "written", head, row };
			},
		);
		return written.kind === "written"
			? { kind: "created", preset: await this.#view(written) }
			: written;
	}

	/**
	 * 修改运行预设：没有 `params` 时只改名称和说明（失效的预设也可以改名）；给了 `params` 时它是预设参数的完整清单，
	 * 和新建时按同样的规则对照最新版本检查（预设行加锁，同时修改的请求依次执行）。后保存的覆盖先保存的，只记下最后修改人和时间（ADR 0024）。
	 */
	async update(
		orchestrationId: string,
		presetId: string,
		changes: PresetChanges,
		actor: Actor,
	): Promise<UpdatePresetResult> {
		try {
			const written = await this.deps.db.transaction(
				async (
					tx,
				): Promise<(Written & { previousName: string; changed: boolean }) | PresetRejection> => {
					await this.#limitLockWait(tx);
					const head = await lockedHead(tx, orchestrationId);
					const saved = head && (await findPreset(tx, orchestrationId, presetId, { lock: true }));
					if (!head || !saved) return { kind: "not_found" };
					const badName =
						changes.name === undefined ? undefined : nameRejection(changes.name, saved.name);
					if (badName) return badName;
					let written:
						| { values: Record<string, unknown>; secretRefs: Record<string, string> }
						| undefined;
					if (changes.params !== undefined) {
						const checked = await this.#checked(tx, head, changes.params, true);
						if ("issues" in checked) return { kind: "invalid", issues: checked.issues };
						written = checked;
					}
					const [row] = await tx
						.update(runPresets)
						.set({
							...(changes.name === undefined ? {} : { name: changes.name }),
							...(changes.description === undefined ? {} : { description: changes.description }),
							...(written === undefined
								? {}
								: { values: written.values, secretRefs: written.secretRefs }),
							updatedAt: this.deps.clock.now(),
							updatedBy: actor.name,
							updatedByUserId: actor.userId,
						})
						.where(eq(runPresets.id, presetId))
						.returning();
					const changed =
						(changes.name !== undefined && changes.name !== saved.name) ||
						(changes.description !== undefined && changes.description !== saved.description) ||
						(written !== undefined &&
							!(
								isDeepStrictEqual(written.values, saved.values) &&
								isDeepStrictEqual(written.secretRefs, saved.secretRefs)
							));
					return {
						kind: "written",
						head,
						row: row as PresetRow,
						previousName: saved.name,
						changed,
					};
				},
			);
			if (written.kind !== "written") return written;
			return {
				kind: "updated",
				preset: await this.#view(written),
				previousName: written.previousName,
				changed: written.changed,
			};
		} catch (error) {
			if (isNameTaken(error)) return { kind: "name_taken" };
			throw error;
		}
	}

	/** 复制运行预设：新的 ID 和新名称，说明、值和对项目密钥的引用不变，最后修改人记为复制的人。 */
	async copy(
		orchestrationId: string,
		presetId: string,
		name: string,
		actor: Actor,
	): Promise<CopyPresetResult> {
		const written = await this.deps.db.transaction(
			async (tx): Promise<(Written & { sourceName: string }) | PresetRejection> => {
				await this.#limitLockWait(tx);
				const head = await lockedHead(tx, orchestrationId);
				const source = head && (await findPreset(tx, orchestrationId, presetId));
				if (!head || !source) return { kind: "not_found" };
				const badName = nameRejection(name);
				if (badName) return badName;
				// 和保存一样给引用的密钥加共享锁（{@link lockSecrets}）：读到源预设之后密钥刚被删掉时不复制。
				const gone = await lockSecrets(tx, head.project, Object.values(presetRefs(source)));
				if (gone.length > 0) {
					return {
						kind: "invalid",
						issues: [
							{
								code: "custom",
								path: ["params"],
								message: `运行预设引用的项目密钥 ${gone.join("、")} 刚被删除，没有复制：先改好这个预设`,
							},
						],
					};
				}
				const fields = {
					name,
					description: source.description,
					values: source.values,
					secretRefs: source.secretRefs,
				};
				const row = await insertPreset(
					tx,
					newPresetRow(orchestrationId, fields, actor, this.deps.clock.now()),
				);
				if (!row) return { kind: "name_taken" };
				return { kind: "written", head, row, sourceName: source.name };
			},
		);
		return written.kind === "written"
			? {
					kind: "copied",
					preset: await this.#view(written),
					sourceName: written.sourceName,
				}
			: written;
	}

	/**
	 * 删除运行预设；已有运行上记下的预设 ID、名称和预设参数的名单不受影响。返回删掉的预设的名称，预设不存在时返回 undefined。
	 */
	async remove(orchestrationId: string, presetId: string): Promise<string | undefined> {
		const [removed] = await this.deps.db
			.delete(runPresets)
			.where(and(eq(runPresets.id, presetId), eq(runPresets.orchestrationId, orchestrationId)))
			.returning({ name: runPresets.name });
		return removed?.name;
	}
}
