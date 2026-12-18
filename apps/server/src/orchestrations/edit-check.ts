import { isEmptyDiff } from "@sfly/orchestration";
import type {
	DocumentDiffView,
	OrchestrationDocument,
	StoredOrchestrationDocument,
	VersionCheckView,
} from "@sfly/schema";
import type { Db } from "../db/database.js";
import type { ProjectId } from "../projects/project-id.js";
import { secretNamesIn } from "../secrets/project-secrets.js";
import type { Clearance } from "./document-size.js";
import {
	checkedWarnings,
	type ErrorLog,
	type PreviousStatic,
	previousStaticCheck,
	savedWarnings,
	tolerated,
	versionDiffFrom,
} from "./version-check.js";

/**
 * 局部编辑提交之前的检查（#1383）。一次有改动的编辑要对着同一份最新版本做两遍事：提交之前判断有没有改动，提交之后算响应里的
 * 警告和差异。这里把提交之前算出来、提交之后还用得上的几样（{@link CheckedEdit}）交回给路由，同一个请求里接着用，不再各算一遍；
 * 都只在这个请求里用局部变量传，不留到别的请求。
 */

/** 过了保存之前每一道检查的文档（`OrchestrationStore` 的检查和局部编辑的检查共用的前一半）。 */
export interface AdmittedDocument {
	kind: "admitted";
	/** 场景所在的项目。 */
	project: ProjectId;
	/** 保存之后会存成的文档。 */
	document: OrchestrationDocument;
	/** 最新版本的文档（还没有版本时没有）。 */
	previous: StoredOrchestrationDocument | undefined;
	/** 大小检查的放行凭证：针对 `document` 这一个对象。 */
	cleared: Clearance;
}

/** 一次有改动的编辑在提交之前算好、提交和提交之后接着用的几样。 */
export interface CheckedEdit {
	/** 保存之后会存成的文档：原样交给保存（`cleared` 认的是这一个对象）。 */
	document: OrchestrationDocument;
	/** 大小检查的放行凭证，保存的第一次尝试接着用。 */
	cleared: Clearance;
	/**
	 * 最新版本自己的静态检查结果，提交之后给新版本的警告加 `existing` 时用。没有的两种情况：还没有版本；提交之前没算出来
	 * （已经记了日志）——提交之后照常对着上一个版本重算，不把没算出来当成没有警告。
	 */
	previousStatic: PreviousStatic | undefined;
	/** 从最新版本出发的差异：提交之后拿存下的版本再比一次，最新版本不用再整理一遍。 */
	diffFrom: (after: StoredOrchestrationDocument) => DocumentDiffView;
}

/** `unchanged`：编辑之后和最新版本没有差别，不保存，`check` 是完整的警告和（空的）差异。`changed`：有改动，见 {@link CheckedEdit}。 */
export type EditCheck =
	| { kind: "unchanged"; check: VersionCheckView }
	| { kind: "changed"; edit: CheckedEdit };

/**
 * 先算差异。没有改动时不保存，所以在这里算完整的警告（和检查接口同一组）；有改动时响应里的警告要对着存下的版本算，
 * 这里只算上一个版本的那一半。两处都只是提示：算不出来时记日志（版本还没有保存的那一步），不挡保存。
 * `diffBase` 是差异的起点：最新版本，还没有版本时是初始文档。
 */
export async function editCheck(
	db: Db,
	orchestrationId: string,
	admitted: AdmittedDocument,
	diffBase: StoredOrchestrationDocument,
	log: ErrorLog,
): Promise<EditCheck> {
	const { project, document, previous, cleared } = admitted;
	const diffFrom = versionDiffFrom(diffBase);
	const diff = diffFrom(document);
	if (isEmptyDiff(diff)) {
		// 只检查、不保存：只是提示，不加锁。
		const secrets = await secretNamesIn(db, project);
		const warnings = await savedWarnings(
			log,
			() => checkedWarnings(db, project, orchestrationId, document, previous, secrets),
			"unsaved",
		);
		return { kind: "unchanged", check: { warnings, diff } };
	}
	const previousStatic =
		previous && (await tolerated(log, () => previousStaticCheck(db, project, previous), "unsaved"));
	return { kind: "changed", edit: { document, cleared, previousStatic, diffFrom } };
}
