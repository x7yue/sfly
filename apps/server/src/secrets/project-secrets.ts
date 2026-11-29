// 项目密钥（#503，ADR 0029「密钥」）：长期存放的 secret 原值只在这里，按 `seal.ts` 加密存放，附加数据是密钥 ID
// （一条密钥的密文挪到别的行上解不开）。接口能做的只有设置、替换、删除和列名字；解出原值的只有 {@link ProjectSecrets.values}，
// 给触发准入（检查引用）和引擎（派发时解析引用）用，它的结果只进运行的加密副本和派发给 Agent 的内容，不进任何接口的响应。
import { randomUUID } from "node:crypto";
import { SECRET_VALUE_MAX_BYTES, type SecretView } from "@sfly/schema";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Actor } from "../actor.js";
import type { Clock } from "../clock.js";
import type { Db, Tx } from "../db/database.js";
import { projectSecrets } from "../db/vault-schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { open, seal } from "./seal.js";

/** 密文的附加数据：这条密钥的 ID。 */
const aadOf = (id: string) => `project_secret:${id}`;

export type SetSecretResult =
	| { ok: true; created: boolean; view: SecretView }
	| { ok: false; reason: "too_large"; bytes: number };

const viewOf = (row: typeof projectSecrets.$inferSelect): SecretView => ({
	name: row.name,
	created_at: row.createdAt.toISOString(),
	updated_at: row.updatedAt.toISOString(),
	updated_by: row.updatedBy,
});

export class ProjectSecrets {
	readonly #key: Buffer;

	constructor(private readonly deps: { db: Db; clock: Clock; key: Buffer }) {
		this.#key = deps.key;
	}

	/** 项目里的密钥，按名字排序；只有名字和设置的时间、人。 */
	async list(project: ProjectId): Promise<SecretView[]> {
		const rows = await this.deps.db
			.select()
			.from(projectSecrets)
			.where(eq(projectSecrets.projectId, project))
			.orderBy(asc(projectSecrets.name));
		return rows.map(viewOf);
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
			if (created) return { ok: true, created: true, view: viewOf(created) };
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
		return { ok: true, created: false, view: viewOf(replaced) };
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

	/** 删除一个密钥；没有这个密钥时返回 false。 */
	async delete(project: ProjectId, name: string): Promise<boolean> {
		const removed = await this.deps.db
			.delete(projectSecrets)
			.where(and(eq(projectSecrets.projectId, project), eq(projectSecrets.name, name)))
			.returning({ id: projectSecrets.id });
		return removed.length > 0;
	}
}
