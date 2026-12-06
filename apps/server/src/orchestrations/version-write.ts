import { fillMissingPositions } from "@sfly/orchestration";
import type { OrchestrationDocument, SecretDefaultProblem } from "@sfly/schema";
import { reservedParamIssues, withoutRemovedFields } from "@sfly/schema";
import type { Db } from "../db/database.js";
import { orchestrationVersions } from "../db/schema.js";
import type { ProjectId } from "../projects/project-id.js";
import { lockSecrets } from "../secrets/project-secrets.js";
import { assertCleared, type Clearance, DocumentRejected } from "./document-size.js";
import { secretParamProblems, secretRefsIn } from "./secret-defaults.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * 保存之前对上传的文档做的处理，保存和检查共用：收下的已移除字段（空的 `sticky_notes`，ADR 0028）不存进新版本；
 * secret 参数的写法不对（{@link secretParamProblems}）时返回问题清单；没有坐标的节点按整理布局补上（命令行和 API 上传的节点可以不写坐标）。
 */
export function prepareDocument(
	document: OrchestrationDocument,
): { document: OrchestrationDocument } | { problems: SecretDefaultProblem[] } {
	const problems = secretParamProblems(document);
	if (problems.length > 0) return { problems };
	return { document: fillMissingPositions(withoutRemovedFields(document)) };
}

/**
 * 给这几份文档里引用的密钥加共享锁（{@link lockSecrets}），返回其中项目里有的（锁住了的）名字。保存、恢复、复制场景都在追加版本的事务里调，
 * 第一份是要成为最新版本的文档。删除密钥先给这一行加排他锁、再看最新版本里的引用，两边总有一个等另一个提交。
 * 在写下引用的事务里，「密钥在不在」只认这里的结果：加锁那一刻没有、之后才建好的密钥没被锁住，按没有算，不再另查一遍。
 * 引用了项目里没有的密钥照常保存（保存时只提醒，严格保存不保存）。
 */
export async function lockRefs(
	tx: Tx,
	project: ProjectId,
	...documents: Array<Parameters<typeof secretRefsIn>[0] | undefined>
): Promise<Set<string>> {
	const names = [
		...new Set(documents.flatMap((doc) => (doc ? secretRefsIn(doc).map((ref) => ref.secret) : []))),
	];
	const missing = new Set(await lockSecrets(tx, project, names));
	return new Set(names.filter((name) => !missing.has(name)));
}

/**
 * 写一个新版本：控制面写 `orchestration_versions` 的唯一出口，保存（含局部编辑）、恢复旧版本、复制场景都经过这里。
 * 要带一张针对这份文档的放行凭证（{@link Clearance}，大小在事务之前、锁外核对过）；文档里有叫 `__proto__` 的入口参数时不写，
 * 抛出 {@link DocumentRejected}（事务回滚，调用方转成 400 `invalid_document`）：存量版本里的这个名字照常能读，只是不能经恢复、
 * 复制带进新版本。
 */
export async function insertVersion(
	tx: Tx,
	version: typeof orchestrationVersions.$inferInsert,
	cleared: Clearance,
) {
	assertCleared(cleared, version.document);
	const issues = reservedParamIssues(version.document);
	if (issues.length > 0) throw new DocumentRejected(issues);
	return tx.insert(orchestrationVersions).values(version).returning();
}
