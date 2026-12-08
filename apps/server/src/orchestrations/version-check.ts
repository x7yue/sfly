import {
	diffDocuments,
	limitWarnings,
	mergedCount,
	warningIdentity as warningKey,
} from "@sfly/orchestration";
import {
	type CheckedWarningView,
	type DocumentDiffView,
	type DocumentWarningView,
	PRESET_INVALIDATED_WARNING,
	type StoredOrchestrationDocument,
	type VersionCheckView,
} from "@sfly/schema";
import type { Db, Tx } from "../db/database.js";
import { presetInvalidatedWarnings } from "../presets/preset-invalidation.js";
import type { ProjectId } from "../projects/project-id.js";
import { checkDocument } from "./document-checks.js";
import { secretRefUnknownWarnings } from "./secret-defaults.js";

/**
 * 一份即将成为（或已经成为）场景新版本的文档的警告，保存、恢复和检查（#424）共用这一处：
 * 文档的静态检查，加上会让运行预设失效的改动，以及 secret 参数的默认值引用了项目里没有的密钥的提醒（只提醒，不阻止保存）。
 * `document` 是新版本的文档、`previous` 是它的上一个版本（第一个版本没有）。
 * `project` 是场景所在的项目：检查里的包、Agent 都只在它的范围里找。`session` 是新版本属于的会话（`checkDocument`）。
 * `db` 由调用方传：在保存的事务里检查（`strict`）时传事务对象。
 * `secrets` 是项目里有的密钥名，由调用方给：保存的事务里是加锁的结果（`lockRefs`），这个事务里「密钥在不在」只认它；只提示的地方
 * （检查接口、保存之后响应里的警告）用 `secretNamesIn`。
 */
export async function versionWarnings(
	db: Db | Tx,
	project: ProjectId,
	session: string | null,
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
): Promise<DocumentWarningView[]> {
	// 合在一起再限一次：同一个节点上同一种警告逐条列的条数有上限（文档检查那一份已经限过，这里补上另外两类）。
	return limitWarnings([
		...(await checkDocument(db, project, document, session)),
		...(await presetInvalidatedWarnings(db, orchestrationId, previous, document)),
		...secretRefUnknownWarnings(document, secrets),
	]);
}

/** 记一条错误日志的地方（请求的 `log`）。 */
export interface ErrorLog {
	error(fields: unknown, message: string): void;
}

/** 警告算不出来时记日志的位置：版本已经存下（保存、恢复、复制、局部编辑提交之后），还是还没存（局部编辑提交之前的检查）。 */
export type WarningStage = "saved" | "unsaved";

const FAILED_TEXT: Record<WarningStage, string> = {
	saved: "版本已经保存，它的警告没有算出来",
	unsaved: "版本还没有保存，这一步的警告没有算出来",
};

/**
 * 警告只是提示：算不出来时记日志、给空的列表，响应照常是成功的；不能因为提示算不出来，让一份已经存下的文档回错误。
 * 日志只记发生在哪一步（`stage`）；请求的 `log` 带着请求编号，对得上同一个请求的其他日志。
 */
export async function savedWarnings<T>(
	log: ErrorLog,
	compute: () => Promise<T[]>,
	stage: WarningStage = "saved",
): Promise<T[]> {
	try {
		return await compute();
	} catch {
		log.error({ stage }, FAILED_TEXT[stage]);
		return [];
	}
}

/**
 * 两份场景文档的差异：@sfly/orchestration 的 diffDocuments，前端的版本对比用的是同一个函数。
 */
export function versionDiff(
	before: StoredOrchestrationDocument,
	after: StoredOrchestrationDocument,
): DocumentDiffView {
	return diffDocuments(before, after);
}

/** 同一个节点（或注释框）上同一种警告的标识，和 `limitWarnings` 合并时一致。 */
const groupKey = (w: {
	code: string;
	node_id?: string | undefined;
	annotation_id?: string | undefined;
}) => JSON.stringify([w.code, w.node_id ?? null, w.annotation_id ?? null]);

/** 每组警告合计有几条（合并后的那一条算它代表的条数）。 */
function groupTotals(warnings: readonly DocumentWarningView[]): Map<string, number> {
	const totals = new Map<string, number>();
	for (const w of warnings)
		totals.set(groupKey(w), (totals.get(groupKey(w)) ?? 0) + mergedCount(w));
	return totals;
}

/**
 * 给新文档的警告加上 `existing`：最新版本（`previous`）里有没有同一条。最新版本的警告对着它自己跑同样的静态检查和
 * 引用了不存在的密钥的提醒（会失效的运行预设说的就是这次改动，不算已有）；同一个对象上同一种警告有几条，最新版本里有几条就有几条算已有。
 * 逐条列出的警告按「同一条警告」的键和条数对；合并后的那一条（代表后面没有逐条列出的那些）不能这样对，它的键只是被合并的第一条的：
 * 同一组警告的合计条数比最新版本里同一组的多，它就算新增，不多（改好了几条、或者原样）才算已有。
 * `secrets` 和新文档用的是同一份（{@link versionWarnings}）。
 */
async function flagExistingWarnings(
	db: Db | Tx,
	project: ProjectId,
	session: string | null,
	warnings: readonly DocumentWarningView[],
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
): Promise<CheckedWarningView[]> {
	const before = previous
		? limitWarnings([
				...(await checkDocument(db, project, previous, session)),
				...secretRefUnknownWarnings(previous, secrets),
			])
		: [];
	const remaining = new Map<string, number>();
	for (const w of before) remaining.set(warningKey(w), (remaining.get(warningKey(w)) ?? 0) + 1);
	const totalsBefore = groupTotals(before);
	const totalsNow = groupTotals(warnings);
	return warnings.map((w) => {
		if (w.code === PRESET_INVALIDATED_WARNING) return { ...w, existing: false };
		if (mergedCount(w) > 1) {
			const key = groupKey(w);
			return { ...w, existing: (totalsNow.get(key) ?? 0) <= (totalsBefore.get(key) ?? 0) };
		}
		const key = warningKey(w);
		const left = remaining.get(key) ?? 0;
		const existing = left > 0;
		if (existing) remaining.set(key, left - 1);
		return { ...w, existing };
	});
}

/**
 * 检查一份即将成为新版本的文档（#424）：检查接口、保存的 `strict`、局部编辑（#470）共用。
 * 返回和保存时相同的警告（每条带 `existing`）和相对 `diffBase` 的差异。`previous` 是最新版本（还没有版本时没有），
 * `diffBase` 是差异的起点（还没有版本时是初始文档）。`secrets` 是项目里有的密钥名（{@link versionWarnings}）。
 */
export async function versionCheck(
	db: Db | Tx,
	project: ProjectId,
	session: string | null,
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	diffBase: StoredOrchestrationDocument,
	secrets: ReadonlySet<string>,
	/** 给了：警告算不出来时按 {@link savedWarnings}（还没保存的那一步）处理。 */
	tolerant?: ErrorLog,
): Promise<VersionCheckView> {
	const checked = () =>
		checkedWarnings(db, project, session, orchestrationId, document, previous, secrets);
	return {
		warnings: tolerant ? await savedWarnings(tolerant, checked, "unsaved") : await checked(),
		diff: versionDiff(diffBase, document),
	};
}

/** {@link versionCheck} 的警告部分：新文档的警告，每条带 `existing`。 */
export async function checkedWarnings(
	db: Db | Tx,
	project: ProjectId,
	session: string | null,
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
): Promise<CheckedWarningView[]> {
	const warnings = await versionWarnings(
		db,
		project,
		session,
		orchestrationId,
		document,
		previous,
		secrets,
	);
	return flagExistingWarnings(db, project, session, warnings, previous, secrets);
}

/** 这次改动新带进来的警告（`strict` 和 `sfly scenario check` 的退出码只看它们）。 */
export const newWarnings = (check: VersionCheckView) => check.warnings.filter((w) => !w.existing);
