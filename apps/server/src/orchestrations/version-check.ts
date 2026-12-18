import {
	addFingerprints,
	diffDocuments,
	diffFrom,
	type Fingerprint,
	limitWarnings,
	mergedCount,
	NO_FINGERPRINT,
	printOf,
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
 * `project` 是场景所在的项目：检查里的包、Agent 都只在它的范围里找。
 * `db` 由调用方传：在保存的事务里检查（`strict`）时传事务对象。
 * `secrets` 是项目里有的密钥名，由调用方给：保存的事务里是加锁的结果（`lockRefs`），这个事务里「密钥在不在」只认它；只提示的地方
 * （检查接口、保存之后响应里的警告）用 `secretNamesIn`。
 */
export async function versionWarnings(
	db: Db | Tx,
	project: ProjectId,
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
): Promise<DocumentWarningView[]> {
	// 合在一起再限一次：同一个节点上同一种警告逐条列的条数有上限（文档检查那一份已经限过，这里补上另外两类）。
	return limitWarnings([
		...(await checkDocument(db, project, document)),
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
	return (await tolerated(log, compute, stage)) ?? [];
}

/**
 * {@link savedWarnings} 的那一种处理，只是算不出来时给 `undefined`，不给空的列表：结果还要留给后面用的地方
 * （{@link PreviousStatic}），「没算出来」和「算出来是空的」要分得开。
 */
export async function tolerated<T>(
	log: ErrorLog,
	compute: () => Promise<T>,
	stage: WarningStage,
): Promise<T | undefined> {
	try {
		return await compute();
	} catch {
		log.error({ stage }, FAILED_TEXT[stage]);
		return undefined;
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

/**
 * 从同一份 `before` 出发比几份文档（@sfly/orchestration 的 diffFrom）：`before` 只整理一次，结果和 {@link versionDiff} 一样。
 * 局部编辑的一次请求里要拿最新版本比两次（提交前判断有没有改动、提交后算响应里的差异，#1383）。
 */
export function versionDiffFrom(
	before: StoredOrchestrationDocument,
): (after: StoredOrchestrationDocument) => DocumentDiffView {
	return diffFrom(before);
}

/**
 * 最新版本自己的静态检查结果（{@link checkDocument}），给新文档的警告加 `existing` 时要用的那一半。
 * 局部编辑在提交之前就要算它（判断有没有改动的那一步），提交之后算响应里的警告时接着用，不再对着同一个版本算第二次（#1383）；
 * 只在同一个请求里用局部变量传，不留到别的请求。
 */
export type PreviousStatic = readonly DocumentWarningView[];

/** 算 {@link PreviousStatic}：`previous` 是最新版本的文档。 */
export function previousStaticCheck(
	db: Db | Tx,
	project: ProjectId,
	previous: StoredOrchestrationDocument,
): Promise<PreviousStatic> {
	return checkDocument(db, project, previous);
}

/** 同一个节点（或注释框）上同一种警告的标识，和 `limitWarnings` 合并时一致。 */
const groupKey = (w: {
	code: string;
	node_id?: string | undefined;
	annotation_id?: string | undefined;
}) => JSON.stringify([w.code, w.node_id ?? null, w.annotation_id ?? null]);

/** 一组警告的合计：条数（合并后的那一条算它代表的条数）和各条的标记。 */
interface GroupSum {
	count: number;
	print: Fingerprint;
}

/** 只算 `keys` 里的那几组。 */
function groupSums(
	warnings: readonly DocumentWarningView[],
	keys: ReadonlySet<string>,
): Map<string, GroupSum> {
	const sums = new Map<string, GroupSum>();
	for (const w of warnings) {
		const key = groupKey(w);
		if (!keys.has(key)) continue;
		const sum = sums.get(key) ?? { count: 0, print: NO_FINGERPRINT };
		sum.count += mergedCount(w);
		sum.print = addFingerprints(sum.print, printOf(w));
		sums.set(key, sum);
	}
	return sums;
}

/** 最新版本里这一组和新文档里的比：多了、或者条数一样但有不同的，算新增；少了（只是改好了几条）、一样的，算已有。 */
const groupIsExisting = (now: GroupSum | undefined, before: GroupSum | undefined): boolean => {
	if (!now) return true;
	if (!before) return false;
	if (now.count !== before.count) return now.count < before.count;
	return now.print[0] === before.print[0] && now.print[1] === before.print[1];
};

/**
 * 给新文档的警告加上 `existing`：最新版本（`previous`）里有没有同一条。最新版本的警告对着它自己跑同样的静态检查和
 * 引用了不存在的密钥的提醒（会失效的运行预设说的就是这次改动，不算已有）；同一个对象上同一种警告有几条，最新版本里有几条就有几条算已有。
 * 逐条列出的警告按「同一条警告」的键和条数对。同一组警告有合并的（新文档里或最新版本里）时，整组一起比：
 * 条数更多、或条数一样但内容不同（改好一条又多了一条）算新增，条数更少、或完全一样才算已有；
 * 整组算新增时，逐条列出的仍各自按键对，合并的那一条算新增。
 * `secrets` 和新文档用的是同一份（{@link versionWarnings}）。`previousStatic` 是这个请求里已经对着 `previous` 算好的
 * 静态检查结果（{@link PreviousStatic}），给了就不再算；引用了不存在的密钥的提醒每次都按 `secrets` 现算。
 */
async function flagExistingWarnings(
	db: Db | Tx,
	project: ProjectId,
	warnings: readonly DocumentWarningView[],
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
	previousStatic?: PreviousStatic,
): Promise<CheckedWarningView[]> {
	const before = previous
		? limitWarnings([
				...(previousStatic ?? (await previousStaticCheck(db, project, previous))),
				...secretRefUnknownWarnings(previous, secrets),
			])
		: [];
	const remaining = new Map<string, number>();
	for (const w of before) remaining.set(warningKey(w), (remaining.get(warningKey(w)) ?? 0) + 1);
	const merged = new Set<string>();
	for (const w of [...warnings, ...before]) if (mergedCount(w) > 1) merged.add(groupKey(w));
	const sumsNow = groupSums(warnings, merged);
	const sumsBefore = groupSums(before, merged);
	const groupExisting = new Map<string, boolean>();
	for (const key of merged)
		groupExisting.set(key, groupIsExisting(sumsNow.get(key), sumsBefore.get(key)));
	return warnings.map((w) => {
		if (w.code === PRESET_INVALIDATED_WARNING) return { ...w, existing: false };
		if (groupExisting.get(groupKey(w)) === true) return { ...w, existing: true };
		if (mergedCount(w) > 1) return { ...w, existing: false };
		const wKey = warningKey(w);
		const left = remaining.get(wKey) ?? 0;
		const existing = left > 0;
		if (existing) remaining.set(wKey, left - 1);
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
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	diffBase: StoredOrchestrationDocument,
	secrets: ReadonlySet<string>,
): Promise<VersionCheckView> {
	return {
		warnings: await checkedWarnings(db, project, orchestrationId, document, previous, secrets),
		diff: versionDiff(diffBase, document),
	};
}

/**
 * {@link versionCheck} 的警告部分：新文档的警告，每条带 `existing`。`previousStatic` 见 {@link flagExistingWarnings}：
 * 必须是对着同一份 `previous` 算出来的。
 */
export async function checkedWarnings(
	db: Db | Tx,
	project: ProjectId,
	orchestrationId: string,
	document: StoredOrchestrationDocument,
	previous: StoredOrchestrationDocument | undefined,
	secrets: ReadonlySet<string>,
	previousStatic?: PreviousStatic,
): Promise<CheckedWarningView[]> {
	const warnings = await versionWarnings(db, project, orchestrationId, document, previous, secrets);
	return flagExistingWarnings(db, project, warnings, previous, secrets, previousStatic);
}

/** 这次改动新带进来的警告（`strict` 和 `sfly scenario check` 的退出码只看它们）。 */
export const newWarnings = (check: VersionCheckView) => check.warnings.filter((w) => !w.existing);
