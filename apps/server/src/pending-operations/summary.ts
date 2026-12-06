// 待批准的操作的请求摘要（#496）：存操作时按接口算好「这个请求要做什么」，批准人据此分开两条同一类的操作；请求体加密存放、不返回。
//
// 场景的保存、局部编辑不另算一套：用保存的检查（`OrchestrationStore.checkVersion`：和保存同样的步骤，只读、不加锁、不追加版本、
// 只读密钥的名字不读值；局部编辑先经 `prepareEdits`，和路由一样），从检查的结果里拿「实际会存成的文档」和「最新版本的文档」
// （还没有版本时是新建场景的初始文档），交给 `diffDocuments` 算差异。检查过不了的（编辑起点不是最新、文档不合法、secret 参数写法不对，
// 严格保存时这次改动带进来了新的警告），和保存一样做不成：如实写「按现在的版本这个请求做不成」和原因的种类。恢复版本没有检查这一步
// （保存路径原样追加那个版本的文档，只核对 `__proto__` 参数），照它做。差异只写改了哪里、是加上去掉还是改，不写任何值：
// 值可能带着 secret（请求体还没经过业务层的检查）。
//
// 输出是分段的（契约的 `OperationSummary`）：固定文案和成员写的东西（场景名、节点 ID、字段路径、预设名）分开，控制台逐段显示。
import { diffDocuments } from "@sfly/orchestration";
import {
	type DocumentDiffView,
	type OperationSummary,
	reservedParamIssues,
	type SummarySegment,
} from "@sfly/schema";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions, runPresets, runs } from "../db/schema.js";
import {
	type CheckVersionResult,
	initialDocument,
	type OrchestrationStore,
} from "../orchestrations/orchestration-store.js";
import { prepareEdits } from "../orchestrations/scenario-edits.js";
import { newWarnings } from "../orchestrations/version-check.js";

/** 摘要最多几行：改动很多时后面合成一行「还有 N 处」。 */
const SUMMARY_MAX_LINES = 20;

type Line = SummarySegment[];

/** 存下的摘要：算出来的，或者算不出来的；没有摘要的不存（`null`）。 */
export type StoredSummary = Exclude<OperationSummary, { state: "none" }>;

/** 要算摘要的请求：接口的路径模板（`方法 路径`）、路径参数、请求体（已经过契约校验，这里仍按不可信的数据读）、发起的会话。 */
export interface SummaryRequest {
	route: string;
	params: Record<string, string>;
	body: unknown;
	sessionId: string | null;
}

export interface SummaryDeps {
	db: Db;
	orchestrations: OrchestrationStore;
}

const text = (value: string): SummarySegment => ({ text: value });
const member = (value: string): SummarySegment => ({ member: value });

/**
 * 算这个请求的摘要；这类请求不算摘要时为 null。读库、连接出错照常抛出（这次提交就做不成，调用方不接住）；
 * 计算本身出错也抛出，由调用方记成「算不出来」（`PendingOperations.submit`）。
 */
export async function summarize(
	deps: SummaryDeps,
	request: SummaryRequest,
): Promise<StoredSummary | null> {
	const lines = await linesOf(deps, request);
	return lines === null ? null : { state: "computed", lines: cap(lines) };
}

async function linesOf(deps: SummaryDeps, request: SummaryRequest): Promise<Line[] | null> {
	const { db } = deps;
	const { route, params, body } = request;
	const id = params.id ?? "";
	switch (route) {
		case "POST /orchestrations/:id/versions": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			const header = [text("保存场景「"), member(scenario.name), text("」的新版本")];
			const base = numberField(body, "base_version");
			const checked = await deps.orchestrations.checkVersion(
				id,
				field(body, "document") as never,
				base,
				request.sessionId,
			);
			// 严格保存：这次改动带进来了新的警告时保存不保存（`saveVersion` 的 `strict`，同一个判断）。
			const strict = field(body, "strict") === true;
			return [header, ...checkedLines(checked, base, scenario.head, strict)];
		}
		case "POST /orchestrations/:id/edits": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			const header = [text("局部编辑场景「"), member(scenario.name), text("」")];
			const edits = await prepareEdits(
				db,
				deps.orchestrations,
				id,
				field(body, "operations") as never,
				request.sessionId,
				numberField(body, "base_version"),
			);
			switch (edits.kind) {
				case "edited": {
					// 和局部编辑的路由一样：作用了操作之后的文档按保存的检查走（局部编辑没有严格保存）。
					const checked = await deps.orchestrations.checkVersion(
						id,
						edits.document,
						edits.base,
						request.sessionId,
					);
					return [header, ...checkedLines(checked, edits.base, scenario.head, false)];
				}
				case "conflict":
					return [header, ...conflict(numberField(body, "base_version"), scenario.head)];
				default:
					return [header, ...rejected(edits.kind)];
			}
		}
		case "POST /orchestrations/:id/versions/:number/restore": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			const number = Number(params.number);
			const header = [
				text("把场景「"),
				member(scenario.name),
				text(
					`」恢复到第 ${Number.isInteger(number) ? number : "？"} 版（现在是第 ${scenario.head} 版）`,
				),
			];
			const [source] = Number.isInteger(number)
				? await db
						.select({ document: orchestrationVersions.document })
						.from(orchestrationVersions)
						.where(
							and(
								eq(orchestrationVersions.orchestrationId, id),
								eq(orchestrationVersions.number, number),
							),
						)
				: [];
			if (source === undefined) return [header, ...cannot(["没有这个版本"])];
			// 恢复把那个版本的文档原样追加成新版本（`restoreVersion`）：只核对叫 `__proto__` 的参数（`insertVersion`）和大小，不补坐标。
			if (
				reservedParamIssues(source.document).length > 0 ||
				(await deps.orchestrations.exceedsSize(id, source.document))
			) {
				return [header, ...rejected("invalid_document")];
			}
			return [header, ...diffLines(diffDocuments(scenario.baseline, source.document))];
		}
		case "PATCH /orchestrations/:id": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			const changed = presentKeys(body).map((key) => SCENARIO_SETTINGS[key] ?? "其他设置");
			return [
				[text("改场景「"), member(scenario.name), text(`」的设置：${unique(changed).join("、")}`)],
			];
		}
		case "POST /orchestrations/:id/unarchive": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			return [[text("取消归档场景「"), member(scenario.name), text("」")]];
		}
		case "POST /orchestrations/:id/presets": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			return [
				[
					text("在场景「"),
					member(scenario.name),
					text("」新建运行预设「"),
					member(stringField(body, "name")),
					text("」"),
				],
				...presetParamLines(field(body, "params")),
			];
		}
		case "PATCH /orchestrations/:id/presets/:presetId": {
			const preset = await presetOf(db, id, params.presetId ?? "");
			if (preset === undefined) return cannot(["运行预设不存在"]);
			const changed = presentKeys(body).map((key) => PRESET_FIELDS[key] ?? "其他");
			return [
				[
					text("改场景「"),
					member(preset.scenario),
					text("」的运行预设「"),
					member(preset.name),
					text(`」：${unique(changed).join("、")}`),
				],
				...presetParamLines(field(body, "params")),
			];
		}
		case "POST /orchestrations/:id/presets/:presetId/copy": {
			const preset = await presetOf(db, id, params.presetId ?? "");
			if (preset === undefined) return cannot(["运行预设不存在"]);
			return [
				[
					text("复制场景「"),
					member(preset.scenario),
					text("」的运行预设「"),
					member(preset.name),
					text("」，新名称「"),
					member(stringField(body, "name")),
					text("」"),
				],
			];
		}
		case "POST /runs/:id/cancel": {
			const [run] = await db
				.select({ scenario: orchestrations.name, version: orchestrationVersions.number })
				.from(runs)
				.innerJoin(orchestrations, eq(orchestrations.id, runs.orchestrationId))
				.innerJoin(orchestrationVersions, eq(orchestrationVersions.id, runs.orchestrationVersionId))
				.where(eq(runs.id, id));
			if (run === undefined) return cannot(["运行不存在"]);
			return [[text("取消场景「"), member(run.scenario), text(`」第 ${run.version} 版的一次运行`)]];
		}
		case "POST /orchestrations/:id/runs": {
			const scenario = await scenarioHead(db, id);
			if (scenario === undefined) return cannot(["场景不存在"]);
			const given = unique([
				...presentKeys(field(body, "params")),
				...presentKeys(field(body, "secret_refs")),
			]);
			return [
				[text("触发场景「"), member(scenario.name), text(`」的最新版本（第 ${scenario.head} 版）`)],
				...(typeof field(body, "preset") === "string" ? [[text("用一个运行预设")]] : []),
				...(given.length > 0
					? [[text("给了参数："), ...joinedItems(given.map((g) => [member(g)]))]]
					: []),
			];
		}
		default:
			return null;
	}
}

const SCENARIO_SETTINGS: Record<string, string> = {
	name: "名称",
	description: "说明",
	run_notification: "运行通知",
	focus_items: "关注项",
};

const PRESET_FIELDS: Record<string, string> = {
	name: "名称",
	description: "说明",
	params: "预设参数",
};

/** 按现在的版本做不成的原因的种类（`prepareVersion`、`prepareEdits` 的拒绝）：固定文案，不带请求里的值。 */
const REJECTED: Record<string, string> = {
	not_found: "场景不存在",
	conflict: "编辑起点不是最新版本",
	invalid_operation: "编辑操作不合法",
	invalid_document: "文档不合法",
	secret_param_rejected: "secret 参数的写法不对",
	strict_rejected: "严格保存，这次改动带进来了新的警告",
};

/**
 * 检查的结果写成几行：过不了的写做不成和原因的种类；过了的对「实际会存成的文档」和「最新版本的文档」（还没有版本时是初始文档）
 * 算差异。`strict` 时这次改动带进来了新的警告也是做不成（严格保存不保存）。
 */
function checkedLines(
	checked: CheckVersionResult,
	base: number | undefined,
	head: number,
	strict: boolean,
): Line[] {
	switch (checked.kind) {
		case "checked":
			if (strict && newWarnings(checked.check).length > 0) return rejected("strict_rejected");
			return diffLines(diffDocuments(checked.previous ?? initialDocument(), checked.document));
		case "conflict":
			return conflict(base, checked.head?.number ?? head);
		default:
			return rejected(checked.kind);
	}
}

function cannot(reasons: string[]): Line[] {
	return [[text(`按现在的版本这个请求做不成：${reasons.join("；")}`)]];
}

function rejected(kind: string): Line[] {
	return cannot([REJECTED[kind] ?? "检查没有通过"]);
}

function conflict(base: number | undefined, head: number): Line[] {
	return cannot([
		base === undefined
			? `${REJECTED.conflict}（现在是第 ${head} 版）`
			: `${REJECTED.conflict}（请求基于第 ${base} 版，现在是第 ${head} 版）`,
	]);
}

/** 场景此刻的名字、最新版本号和文档；`baseline` 是差异的起点：还没有版本时是新建场景的初始文档（和保存、检查一样）。 */
async function scenarioHead(db: Db, id: string) {
	const [row] = await db
		.select({
			name: orchestrations.name,
			head: orchestrations.headVersion,
			document: orchestrationVersions.document,
		})
		.from(orchestrations)
		.leftJoin(
			orchestrationVersions,
			and(
				eq(orchestrationVersions.orchestrationId, orchestrations.id),
				eq(orchestrationVersions.number, orchestrations.headVersion),
			),
		)
		.where(eq(orchestrations.id, id));
	if (row === undefined) return undefined;
	const document = row.document ?? undefined;
	return { name: row.name, head: row.head, document, baseline: document ?? initialDocument() };
}

async function presetOf(db: Db, scenario: string, preset: string) {
	const [row] = await db
		.select({ name: runPresets.name, scenario: orchestrations.name })
		.from(runPresets)
		.innerJoin(orchestrations, eq(orchestrations.id, runPresets.orchestrationId))
		.where(and(eq(runPresets.id, preset), eq(runPresets.orchestrationId, scenario)));
	return row;
}

/** 差异写成几行：只写哪里变了（节点、字段的路径、连线），每个字段是加上、去掉还是改；不写前后的值。 */
function diffLines(diff: DocumentDiffView): Line[] {
	const out: Line[] = [];
	if (diff.settings.length > 0) out.push([text("场景的设置："), ...changes(diff.settings)]);
	for (const node of diff.nodes.added) out.push([text("新增节点 "), ...nodeName(node)]);
	for (const node of diff.nodes.removed) out.push([text("删除节点 "), ...nodeName(node)]);
	for (const node of diff.nodes.changed) {
		out.push([text("改节点 "), ...nodeName(node), text("："), ...changes(node.changes)]);
	}
	for (const edge of diff.edges.added) {
		out.push([text("新增连线 "), member(edge.from), text(" → "), member(edge.to)]);
	}
	for (const edge of diff.edges.removed) {
		out.push([text("删除连线 "), member(edge.from), text(" → "), member(edge.to)]);
	}
	if (diff.moved.length > 0) out.push([text(`移动了 ${diff.moved.length} 个节点的位置`)]);
	const notes = diff.annotations;
	const noteCount = notes.added.length + notes.removed.length + notes.changed.length;
	if (noteCount > 0) out.push([text(`改了 ${noteCount} 个注释框`)]);
	if (out.length === 0) out.push([text("和现在的版本没有差别")]);
	return out;
}

/** 字段的变化：加上（之前没有）、去掉（之后没有）、改（两边都有，包括改成 null）；只写路径。 */
function changes(
	list: readonly { path: string; before?: unknown; after?: unknown }[],
): SummarySegment[] {
	return joinedItems(
		list.map((change) => [
			text(change.before === undefined ? "加上 " : change.after === undefined ? "去掉 " : "改 "),
			member(change.path),
		]),
	);
}

function nodeName(node: { id: string; display_name?: string }): SummarySegment[] {
	return node.display_name === undefined
		? [member(node.id)]
		: [member(node.id), text("（"), member(node.display_name), text("）")];
}

/** 预设参数的清单：只写参数名，引用密钥的标出来（密钥名不是值），值不写。 */
function presetParamLines(params: unknown): Line[] {
	if (!Array.isArray(params)) return [];
	if (params.length === 0) return [[text("预设参数：（无）")]];
	return [
		[
			text("预设参数："),
			...joinedItems(
				params.map((param) => [
					member(stringField(param, "name")),
					...(field(param, "secret_ref") === undefined ? [] : [text("（引用密钥）")]),
				]),
			),
		],
	];
}

/** 几项（每项若干段）之间插入「、」。 */
function joinedItems(items: SummarySegment[][]): SummarySegment[] {
	return items.flatMap((item, index) => (index === 0 ? item : [text("、"), ...item]));
}

function cap(all: Line[]): Line[] {
	if (all.length <= SUMMARY_MAX_LINES) return all;
	const kept = all.slice(0, SUMMARY_MAX_LINES - 1);
	return [...kept, [text(`还有 ${all.length - kept.length} 处`)]];
}

function unique<T>(values: T[]): T[] {
	return [...new Set(values)];
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)[key]
		: undefined;
}

function numberField(value: unknown, key: string): number | undefined {
	const found = field(value, key);
	return typeof found === "number" && Number.isInteger(found) ? found : undefined;
}

/** 名称这类字段：是字符串就照写（成员写的），不是就写「？」（不把对象、数组这类可能装着值的东西转成文字）。 */
function stringField(value: unknown, key: string): string {
	const found = field(value, key);
	return typeof found === "string" ? found : "？";
}

/** 请求体里给了的键（值不是 undefined 的）。 */
function presentKeys(value: unknown): string[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
	return Object.entries(value)
		.filter(([, v]) => v !== undefined)
		.map(([k]) => k);
}
