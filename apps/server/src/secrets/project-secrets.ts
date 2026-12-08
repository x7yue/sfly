// 项目密钥（#503，ADR 0029「密钥」）：长期存放的 secret 原值只在这里，按 `seal.ts` 加密存放，附加数据是密钥 ID
// （一条密钥的密文挪到别的行上解不开）。接口能做的只有设置、替换、删除和列名字；解出原值的只有 {@link ProjectSecrets.values}，
// 给触发准入（检查引用）、预检（大小和短值的警告，只给出个数和长度）和引擎（派发时解析引用）用，原值只进运行的加密副本和派发给
// Agent 的内容，不进任何接口的响应。
import { randomUUID } from "node:crypto";
import { SECRET_VALUE_MAX_BYTES, type SecretUse, type SecretView } from "@sfly/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Actor } from "../actor.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { orchestrations, orchestrationVersions, runPresets } from "../db/schema.js";
import { projectSecrets } from "../db/vault-schema.js";
import { limitWriteLockWait } from "../db/write-waits.js";
import { secretRefsIn } from "../orchestrations/secret-defaults.js";
import { presetRefs } from "../presets/preset-validity.js";
import type { ProjectId } from "../projects/project-id.js";
import { open, seal } from "./seal.js";

/** 密文的附加数据：这条密钥的 ID。 */
const aadOf = (id: string) => `project_secret:${id}`;

export type SetSecretResult =
	| { ok: true; created: boolean; view: SecretView }
	| { ok: false; reason: "too_large"; bytes: number };

export type DeleteSecretResult =
	| { ok: true }
	| { ok: false; reason: "not_found" }
	| { ok: false; reason: "in_use"; usedBy: SecretUse[] };

const viewOf = (row: typeof projectSecrets.$inferSelect, usedBy: SecretUse[]): SecretView => ({
	name: row.name,
	created_at: row.createdAt.toISOString(),
	updated_at: row.updatedAt.toISOString(),
	updated_by: row.updatedBy,
	used_by: usedBy,
});

/**
 * 项目里引用密钥的地方（运行预设的 `secret_refs`），按密钥名分组；给了 `name` 时只找引用它的。按场景名、预设名、参数名排序。
 * 归档的场景的预设也算：恢复之后照样能用它触发。
 */
async function usesIn(
	db: Db | Tx,
	project: ProjectId,
	name?: string,
): Promise<Map<string, SecretUse[]>> {
	const rows = await db
		.select({
			refs: runPresets.secretRefs,
			scenarioId: orchestrations.id,
			scenario: orchestrations.name,
			presetId: runPresets.id,
			preset: runPresets.name,
		})
		.from(runPresets)
		.innerJoin(orchestrations, eq(orchestrations.id, runPresets.orchestrationId))
		.where(
			and(
				eq(orchestrations.projectId, project),
				name === undefined
					? sql`${runPresets.secretRefs} <> '{}'::jsonb`
					: sql`exists (select 1 from jsonb_each_text(${runPresets.secretRefs}) as ref where ref.value = ${name})`,
			),
		)
		.orderBy(asc(orchestrations.name), asc(runPresets.name));
	const uses = new Map<string, SecretUse[]>();
	const add = (secret: string, use: SecretUse) =>
		uses.set(secret, [...(uses.get(secret) ?? []), use]);
	// 场景最新版本里 secret 参数的默认值引用的（旧版本里的不算：触发只用最新版本）。
	const heads = await db
		.select({
			document: orchestrationVersions.document,
			scenarioId: orchestrations.id,
			scenario: orchestrations.name,
			version: orchestrationVersions.number,
		})
		.from(orchestrations)
		.innerJoin(
			orchestrationVersions,
			and(
				eq(orchestrationVersions.orchestrationId, orchestrations.id),
				eq(orchestrationVersions.number, orchestrations.headVersion),
			),
		)
		.where(
			and(
				eq(orchestrations.projectId, project),
				sql`${orchestrationVersions.document} @? '$.nodes[*].params[*].secret_ref'`,
			),
		)
		.orderBy(asc(orchestrations.name));
	for (const head of heads) {
		for (const ref of secretRefsIn(head.document)) {
			if (name !== undefined && ref.secret !== name) continue;
			add(ref.secret, {
				kind: "version",
				scenario_id: head.scenarioId,
				scenario: head.scenario,
				version: head.version,
				node_id: ref.node_id,
				param: ref.param,
			});
		}
	}
	for (const row of rows) {
		for (const [param, secret] of Object.entries(presetRefs({ secretRefs: row.refs })).sort(
			([a], [b]) => (a < b ? -1 : 1),
		)) {
			if (name !== undefined && secret !== name) continue;
			add(secret, {
				kind: "preset",
				scenario_id: row.scenarioId,
				scenario: row.scenario,
				preset_id: row.presetId,
				preset: row.preset,
				param,
			});
		}
	}
	return uses;
}

/** 项目里有的密钥名（不解密）：保存场景版本时提醒引用了不存在的密钥、预检时阻断用。 */
export async function secretNamesIn(db: Db | Tx, project: ProjectId): Promise<Set<string>> {
	const rows = await db
		.select({ name: projectSecrets.name })
		.from(projectSecrets)
		.where(eq(projectSecrets.projectId, project));
	return new Set(rows.map((row) => row.name));
}

/**
 * 在调用方的事务里给这几个密钥行加共享锁，返回项目里没有的名字。写下引用的事务（保存、复制运行预设，复制场景）都先调它：
 * 删除密钥先给这一行加排他锁、再看引用（{@link ProjectSecrets.delete}），所以两边总有一个等另一个提交——
 * 引用先锁到，删除等它提交之后看得到这条引用，返回 409；删除先锁到，这里等它提交之后读不到这一行，写引用的一方就不写。
 */
export async function lockSecrets(
	tx: Tx,
	project: ProjectId,
	names: readonly string[],
): Promise<string[]> {
	if (names.length === 0) return [];
	const rows = await tx
		.select({ name: projectSecrets.name })
		.from(projectSecrets)
		.where(and(eq(projectSecrets.projectId, project), inArray(projectSecrets.name, [...names])))
		.for("share");
	const found = new Set(rows.map((row) => row.name));
	return [...new Set(names)].filter((name) => !found.has(name));
}

export class ProjectSecrets {
	readonly #key: Buffer;

	constructor(private readonly deps: { db: Db; clock: Clock; key: Buffer }) {
		this.#key = deps.key;
	}

	/** 写事务的第一条语句（{@link limitWriteLockWait}）：别的写没有做完时，这一次请求回滚。 */
	#limitLockWait(tx: Tx): Promise<void> {
		return limitWriteLockWait(this.deps.db, tx);
	}

	/** 项目里的密钥，按名字排序；只有名字、设置的时间和人、引用它的地方。 */
	async list(project: ProjectId): Promise<SecretView[]> {
		const rows = await this.deps.db
			.select()
			.from(projectSecrets)
			.where(eq(projectSecrets.projectId, project))
			.orderBy(asc(projectSecrets.name));
		const uses = await usesIn(this.deps.db, project);
		return rows.map((row) => viewOf(row, uses.get(row.name) ?? []));
	}

	/**
	 * 设置一个密钥：没有就新建，有就整个替换（ID 不变，密文按 ID 重新加密）。值按 JSON 存，JSON 文本超过上限时不存。
	 * 密文绑着 ID，所以不能靠按名字的 `on conflict` 改写：同名的两个新建同时到，后插入的那个什么也没写进去（`do nothing`），
	 * 再按已有的那一行替换一次，后写的生效；要替换的那一行刚被删掉时按新建再来一次。
	 */
	async set(
		project: ProjectId,
		name: string,
		value: unknown,
		actor: Actor,
	): Promise<SetSecretResult> {
		const plain = Buffer.from(JSON.stringify(value), "utf8");
		if (plain.length > SECRET_VALUE_MAX_BYTES) {
			return { ok: false, reason: "too_large", bytes: plain.length };
		}
		const now = this.deps.clock.now();
		const by = { updatedAt: now, updatedBy: actor.name, updatedByUserId: actor.userId };
		const [existing] = await this.#find(project, name);
		if (existing === undefined) {
			const id = randomUUID();
			const [created] = await this.deps.db
				.insert(projectSecrets)
				.values({
					id,
					projectId: project,
					name,
					sealed: seal(this.#key, aadOf(id), plain),
					createdAt: now,
					...by,
				})
				.onConflictDoNothing({ target: [projectSecrets.projectId, projectSecrets.name] })
				.returning();
			if (created) return { ok: true, created: true, view: viewOf(created, []) };
		}
		const [current] = existing ? [existing] : await this.#find(project, name);
		if (!current) throw new Error(`项目密钥 ${name} 新建时撞了名，再找却没有了`);
		const [replaced] = await this.deps.db
			.update(projectSecrets)
			.set({ sealed: seal(this.#key, aadOf(current.id), plain), ...by })
			.where(eq(projectSecrets.id, current.id))
			.returning();
		// 找到之后、替换之前被别人删掉了：按没有它再来一次（新建）。
		if (!replaced) return this.set(project, name, value, actor);
		const uses = await usesIn(this.deps.db, project, name);
		return { ok: true, created: false, view: viewOf(replaced, uses.get(name) ?? []) };
	}

	#find(project: ProjectId, name: string) {
		return this.deps.db
			.select({ id: projectSecrets.id })
			.from(projectSecrets)
			.where(and(eq(projectSecrets.projectId, project), eq(projectSecrets.name, name)));
	}

	/**
	 * 这几个密钥现在的值（解密之后），按名字；项目里没有的名字不在结果里。在调用方的事务里读（触发准入、派发）。
	 * 只给触发准入和引擎用：结果不能进任何接口的响应。
	 */
	async values(
		db: Db | Tx,
		project: ProjectId,
		names: readonly string[],
	): Promise<Map<string, unknown>> {
		if (names.length === 0) return new Map();
		const rows = await db
			.select({ id: projectSecrets.id, name: projectSecrets.name, sealed: projectSecrets.sealed })
			.from(projectSecrets)
			.where(and(eq(projectSecrets.projectId, project), inArray(projectSecrets.name, [...names])));
		return new Map(
			rows.map((row) => [
				row.name,
				JSON.parse(
					open(this.#key, aadOf(row.id), row.sealed, `项目密钥 ${row.name}`).toString("utf8"),
				) as unknown,
			]),
		);
	}

	/** 这几个名字里项目里没有的，有的加共享锁（{@link lockSecrets}）。保存运行预设时检查引用用。 */
	missing(tx: Tx, project: ProjectId, names: readonly string[]): Promise<string[]> {
		return lockSecrets(tx, project, names);
	}

	/**
	 * 删除一个密钥。还被运行预设引用时不删，返回引用它的地方。先给这一行加排他锁再看引用：正在保存、引用它的预设（{@link missing}
	 * 加了共享锁）提交之后才看，看得到它。
	 */
	delete(project: ProjectId, name: string): Promise<DeleteSecretResult> {
		return this.deps.db.transaction(async (tx): Promise<DeleteSecretResult> => {
			await this.#limitLockWait(tx);
			const [row] = await tx
				.select({ id: projectSecrets.id })
				.from(projectSecrets)
				.where(and(eq(projectSecrets.projectId, project), eq(projectSecrets.name, name)))
				.for("update");
			if (!row) return { ok: false, reason: "not_found" };
			const usedBy = (await usesIn(tx, project, name)).get(name) ?? [];
			if (usedBy.length > 0) return { ok: false, reason: "in_use", usedBy };
			await tx.delete(projectSecrets).where(eq(projectSecrets.id, row.id));
			return { ok: true };
		});
	}

	/**
	 * 升级时把运行预设里存的 secret 值搬成一条项目密钥（`preset-secret-move.ts`）：在调用方的事务里新建，名字由调用方挑好（项目里没有）。
	 * 不看值的大小上限：上限是给接口的，搬过来的值原来就在库里，搬不动启动就停在这里。
	 */
	async adopt(
		tx: Tx,
		project: ProjectId,
		name: string,
		value: unknown,
		by: { name: string; userId: string | null },
	): Promise<void> {
		const id = randomUUID();
		const now = this.deps.clock.now();
		await tx.insert(projectSecrets).values({
			id,
			projectId: project,
			name,
			sealed: seal(this.#key, aadOf(id), Buffer.from(JSON.stringify(value), "utf8")),
			createdAt: now,
			updatedAt: now,
			updatedBy: by.name,
			updatedByUserId: by.userId,
		});
	}
}
