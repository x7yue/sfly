import type {
	AnnotationRef,
	DiffEdge,
	DocumentDiff,
	FieldChange,
	NodeRef,
} from "@sfly/orchestration";
import { isEmptyDiff } from "@sfly/orchestration";
import type { VersionSummaryView } from "@sfly/schema";
import { formatDateTime } from "#/lib/format";
import { type FixedPart, type TextPart, untrusted, valueParts } from "#/lib/untrusted-text";

/** 带系统数字的固定文案（fixed 模板串不能插值）：数字来自接口或计数，不是成员写的文字。 */
const literal = (text: string): FixedPart => ({ fixed: text }) as FixedPart;

/**
 * 04-G 版本历史（docs/design/iris/M4-spec/pages-admin.md「04-G · 版本历史」）的纯数据与文案：
 * 草稿 / 已发布状态、时间线选中与可见窗口、页头副题、字段级 diff 行与统计、版本卡摘要、
 * 发布与回滚文案，以及「旧能力 → 新入口」对照表。组件只摆布它们，口径和文案在这里单测。
 */

/** 时间线默认显示的版本卡数；更早的版本点「查看更早 N 个版本」展开（设计稿：5 条可见 + 7 更早 = 12）。 */
export const TIMELINE_VISIBLE = 5;

// ───────────────────────── 草稿 / 已发布 ─────────────────────────

export type VersionState = "draft" | "published";

/**
 * 控制面没有单独的发布状态：每次保存都生成一个不可变的版本，最新保存的版本（head）是「草稿」，更早的都已发布。
 * 草稿被下一次保存替换成已发布，新的最新版本成为新的草稿。
 */
export function versionStateOf(list: readonly VersionSummaryView[], number: number): VersionState {
	return list[0]?.number === number ? "draft" : "published";
}

export const versionStateLabel = (state: VersionState): string =>
	state === "draft" ? "草稿" : "已发布";

// ───────────────────────── 选中与时间线 ─────────────────────────

export interface VersionSelection {
	/** 左侧（改前）的版本；选中的是最早的版本、或 URL 明确给了同一个版本时为 undefined。 */
	a: number | undefined;
	/** 右侧（改后、选中的）版本。 */
	b: number | undefined;
	/** 左右都有、且不是同一个版本时才有可对比的差异。 */
	comparing: boolean;
}

/** 版本表是新的在前（降序）：number 的下一个（更早的）版本。 */
export function previousVersion(
	list: readonly VersionSummaryView[],
	number: number,
): number | undefined {
	const index = list.findIndex((v) => v.number === number);
	return index >= 0 ? list[index + 1]?.number : undefined;
}

/**
 * 从 URL 的 a / b 得到实际对比的两个版本：b 缺省是当前草稿（最新版本），a 缺省是 b 的上一个版本。
 * `?a=1&b=2` 这类任意两版本的链接照旧可用。
 */
export function resolveSelection(
	list: readonly VersionSummaryView[],
	a: number | undefined,
	b: number | undefined,
): VersionSelection {
	const pickedB = b ?? list[0]?.number;
	const pickedA = a ?? (pickedB === undefined ? undefined : previousVersion(list, pickedB));
	return {
		a: pickedA,
		b: pickedB,
		comparing: pickedA !== undefined && pickedB !== undefined && pickedA !== pickedB,
	};
}

/** 点时间线里的版本：与它的上一个版本对比；最早的版本只显示自己。 */
export function pickVersion(
	list: readonly VersionSummaryView[],
	number: number,
): { a: number | undefined; b: number } {
	return { a: previousVersion(list, number), b: number };
}

/**
 * 时间线可见的版本：默认最近 5 个；选中的版本在更早的位置时把它和它上面的都显示出来（选中的卡片不能藏起来）。
 * 展开后显示全部。
 */
export function timelineWindow(
	list: readonly VersionSummaryView[],
	selected: number | undefined,
	showAll: boolean,
): { visible: VersionSummaryView[]; hidden: number } {
	if (showAll) return { visible: [...list], hidden: 0 };
	const index = selected === undefined ? -1 : list.findIndex((v) => v.number === selected);
	const count = Math.min(list.length, Math.max(TIMELINE_VISIBLE, index + 1));
	return { visible: list.slice(0, count), hidden: list.length - count };
}

/** 键盘 ↑ / ↓：在可见的版本卡之间移动到相邻的版本（上 = 更新，下 = 更早）。 */
export function adjacentVersion(
	visible: readonly VersionSummaryView[],
	selected: number | undefined,
	delta: -1 | 1,
): number | undefined {
	const index = visible.findIndex((v) => v.number === selected);
	if (index < 0) return visible[0]?.number;
	return visible[index + delta]?.number;
}

// ───────────────────────── 页头与标题 ─────────────────────────

/** 页头副题：「混合压测 · 当前 v12 草稿 · 已发布 v11 · 共 12 个版本」。场景名是成员写的文字，单独成段。 */
export function versionsHeaderSubtitle(
	name: string,
	list: readonly VersionSummaryView[],
): TextPart[] {
	const latest = list[0];
	if (latest === undefined) return valueParts(name);
	const prev = list[1];
	const published = prev === undefined ? "还没有已发布版本" : `已发布 v${prev.number}`;
	return [
		...valueParts(name),
		literal(` · 当前 v${latest.number} 草稿 · ${published} · 共 ${list.length} 个版本`),
	];
}

export const publishLabel = (latest: number): string => `发布 v${latest}`;

/** diff 面板标题：「v11 已发布 → v12 草稿」；只有一个版本时写「v1 草稿」。 */
export function diffTitle(
	list: readonly VersionSummaryView[],
	selection: VersionSelection,
): string | undefined {
	const { a, b, comparing } = selection;
	if (b === undefined) return undefined;
	const right = `v${b} ${versionStateLabel(versionStateOf(list, b))}`;
	if (!comparing || a === undefined) return right;
	return `v${a} ${versionStateLabel(versionStateOf(list, a))} → ${right}`;
}

// ───────────────────────── 字段级 diff ─────────────────────────

type FieldScope = "settings" | "node" | "annotation";

/** 字段级 diff 里整块对象（节点、连线、注释框、布局）的行标签。 */
export const DIFF_ROW_LABEL = {
	nodeAdded: "新增节点",
	nodeRemoved: "删除节点",
	edgeAdded: "新增连线",
	edgeRemoved: "删除连线",
	annotationAdded: "新增注释框",
	annotationRemoved: "删除注释框",
	moved: "布局",
} as const;

export type FieldDiffOwner =
	| { kind: "node"; node: NodeRef }
	| { kind: "annotation"; annotation: AnnotationRef };

/**
 * 字段级并排 diff 的一行：
 * - `field`：改动的字段（改前、改后的值在 `change` 里；节点、注释框的字段带 owner，在字段名前加上它的名字）；
 * - `node` / `annotation`：整个节点、注释框新增或删除；
 * - `edge`：连线新增或删除；
 * - `moved`：布局移动过的节点。
 */
export type FieldDiffRow =
	| { kind: "field"; key: string; scope: FieldScope; change: FieldChange; owner?: FieldDiffOwner }
	| { kind: "node"; key: string; change: "added" | "removed"; node: NodeRef }
	| { kind: "edge"; key: string; change: "added" | "removed"; edge: DiffEdge }
	| { kind: "annotation"; key: string; change: "added" | "removed"; annotation: AnnotationRef }
	| { kind: "moved"; key: string; ids: readonly string[] };

/** 把差异拆成逐行的字段级变更：场景设置、节点（新增 / 删除 / 改动的字段）、连线、注释框、布局。 */
export function fieldDiffRows(diff: DocumentDiff): FieldDiffRow[] {
	const rows: FieldDiffRow[] = [];
	for (const change of diff.settings)
		rows.push({ kind: "field", key: `settings:${change.path}`, scope: "settings", change });
	for (const node of diff.nodes.added)
		rows.push({ kind: "node", key: `node+${node.id}`, change: "added", node });
	for (const node of diff.nodes.removed)
		rows.push({ kind: "node", key: `node-${node.id}`, change: "removed", node });
	for (const node of diff.nodes.changed)
		for (const change of node.changes)
			rows.push({
				kind: "field",
				key: `node:${node.id}:${change.path}`,
				scope: "node",
				change,
				owner: { kind: "node", node },
			});
	for (const edge of diff.edges.added)
		rows.push({
			kind: "edge",
			key: `edge+${edge.kind}:${edge.from}->${edge.to}`,
			change: "added",
			edge,
		});
	for (const edge of diff.edges.removed)
		rows.push({
			kind: "edge",
			key: `edge-${edge.kind}:${edge.from}->${edge.to}`,
			change: "removed",
			edge,
		});
	for (const annotation of diff.annotations.added)
		rows.push({
			kind: "annotation",
			key: `annotation+${annotation.id}`,
			change: "added",
			annotation,
		});
	for (const annotation of diff.annotations.removed)
		rows.push({
			kind: "annotation",
			key: `annotation-${annotation.id}`,
			change: "removed",
			annotation,
		});
	for (const annotation of diff.annotations.changed)
		for (const change of annotation.changes)
			rows.push({
				kind: "field",
				key: `annotation:${annotation.id}:${change.path}`,
				scope: "annotation",
				change,
				owner: { kind: "annotation", annotation },
			});
	if (diff.moved.length > 0) rows.push({ kind: "moved", key: "moved", ids: diff.moved });
	return rows;
}

// ───────────────────────── 按节点筛选 / 摘要 chip ─────────────────────────

/** 节点筛选的归属 id：`node:<id>`；不属于任何节点的变更（场景设置、连线、注释框、布局）都算 `other`。 */
export type DiffFilterId = "all" | "other" | `node:${string}`;

export interface DiffFilter {
	id: DiffFilterId;
	/** 节点筛选时是该节点的标签（显示名称（节点 ID）或节点 ID）；「全部」「其他变更」没有。 */
	node?: NodeRef;
	/** `all` / `other` 的固定标签；节点筛选的标签从 node 算。 */
	label?: string;
	/** 这个筛选下有几行变更。 */
	count: number;
}

/** 一行变更加到哪个节点上：节点整块、节点字段、节点移动都归节点；其余归「其他变更」。 */
function rowNodeId(row: FieldDiffRow): string | undefined {
	if (row.kind === "node") return row.node.id;
	if (row.kind === "field" && row.owner?.kind === "node") return row.owner.node.id;
	return undefined;
}

/**
 * Diff 顶部的节点筛选 / 摘要 chip：先是「全部」（总变更行数），再按差异里出现的顺序列出每个涉及的节点及它的变更行数，
 * 最后有别的变更（场景设置、连线、注释框、布局）时加上「其他变更」。没有变更时只返回「全部 0」。
 */
export function diffFilters(diff: DocumentDiff): DiffFilter[] {
	const rows = fieldDiffRows(diff);
	const counts = new Map<string, number>();
	const nodes = new Map<string, NodeRef>();
	let other = 0;
	for (const row of rows) {
		if (row.kind === "moved") {
			// 只移动、内容没改的节点：没有节点整块或字段行，按节点 ID 列出。
			for (const id of row.ids) {
				if (!nodes.has(id)) nodes.set(id, { id, kind: "" });
				counts.set(id, (counts.get(id) ?? 0) + 1);
			}
			continue;
		}
		const id = rowNodeId(row);
		if (id === undefined) {
			other += 1;
			continue;
		}
		if (!nodes.has(id)) {
			const node =
				row.kind === "node"
					? row.node
					: row.kind === "field" && row.owner?.kind === "node"
						? row.owner.node
						: { id, kind: "" };
			nodes.set(id, node);
		}
		counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	const filters: DiffFilter[] = [{ id: "all", label: "全部", count: rows.length }];
	for (const node of nodes.values()) {
		filters.push({ id: `node:${node.id}`, node, count: counts.get(node.id) ?? 0 });
	}
	if (other > 0) filters.push({ id: "other", label: "其他变更", count: other });
	return filters;
}

/** 按筛选取字段级 diff 的行：「全部」原样返回；节点筛选只留该节点的行；「其他变更」只留不属于节点的行。 */
export function filterFieldDiffRows(
	rows: readonly FieldDiffRow[],
	filter: DiffFilterId,
): FieldDiffRow[] {
	if (filter === "all") return [...rows];
	if (filter === "other") return rows.filter((row) => rowNodeId(row) === undefined);
	const id = filter.slice("node:".length);
	return rows.filter((row) => rowNodeId(row) === id);
}

export interface DiffStats {
	/** 变更行数（diff 面板的「N 处变更」）。 */
	changes: number;
	/** 涉及的节点数（改动的节点字段、新增 / 删除的节点、移动过的节点去重）。 */
	nodes: number;
}

export function diffStats(diff: DocumentDiff): DiffStats {
	const rows = fieldDiffRows(diff);
	const ids = new Set<string>();
	for (const row of rows) {
		if (row.kind === "node") ids.add(row.node.id);
		else if (row.kind === "field" && row.owner?.kind === "node") ids.add(row.owner.node.id);
		else if (row.kind === "moved") for (const id of row.ids) ids.add(id);
	}
	return { changes: rows.length, nodes: ids.size };
}

/** diff 面板的 meta：「5 处变更 · 3 个节点 · 由 林知远 保存于 12-20 14:02」；没有变更时只写「没有变更 · 由 … 保存于 …」。 */
export function diffMeta(
	diff: DocumentDiff,
	version: Pick<VersionSummaryView, "author" | "created_at">,
	now?: Date,
): TextPart[] {
	const { changes, nodes } = diffStats(diff);
	const head = changes === 0 ? "没有变更 · 由 " : `${changes} 处变更 · ${nodes} 个节点 · 由 `;
	return [
		literal(head),
		untrusted(version.author),
		literal(` 保存于 ${formatDateTime(version.created_at, now)}`),
	];
}

/** diff 面板两列的列头：「v11 已发布」/「v12 草稿」；只有可对比（左右都有且不同）时才有列头。 */
export function columnLabels(
	list: readonly VersionSummaryView[],
	selection: VersionSelection,
): { left: string; right: string } | undefined {
	const { a, b, comparing } = selection;
	if (!comparing || a === undefined || b === undefined) return undefined;
	const label = (number: number) => `v${number} ${versionStateLabel(versionStateOf(list, number))}`;
	return { left: label(a), right: label(b) };
}

/** 只有一个版本可看时 diff 面板的 meta：「由 林知远 保存于 12-20 14:02」。 */
export function versionMeta(
	version: Pick<VersionSummaryView, "author" | "created_at">,
	now?: Date,
): TextPart[] {
	return [
		literal("由 "),
		untrusted(version.author),
		literal(` 保存于 ${formatDateTime(version.created_at, now)}`),
	];
}

/**
 * diff 为空时面板里写的一句。最新草稿与上一个已发布版本一致时写设计稿的「与已发布版本一致」；
 * 对比的是别的版本（例如回滚后对比被回滚的版本）时写「与 vN 内容相同」。
 */
export function emptyDiffMessage(
	draft: boolean,
	a: number | undefined,
	previous: number | undefined,
): string {
	if (a === undefined) return "这是最早的版本，没有更早的版本可以对比。";
	return draft && a === previous ? "与已发布版本一致" : `与 v${a} 内容相同`;
}

/** 只有一个版本可看（最早的版本，或 URL 给了同一个版本）时面板里的说明。 */
export function singlePaneMessage(selection: VersionSelection): string {
	if (selection.a !== undefined && selection.a === selection.b)
		return "同一个版本，没有可对比的差异。";
	return "这是最早的版本，没有更早的版本可以对比。";
}

/**
 * 版本卡上的一行摘要（相对上一个版本）：最新草稿写「N 处变更待发布」，已发布版本写「N 处变更 · 相对 vN」；
 * 最早版本写「首个版本」；差异还没取到时先不写。
 */
export function versionSummary(
	draft: boolean,
	prev: number | undefined,
	diff: DocumentDiff | null,
): string | undefined {
	if (prev === undefined) return "首个版本";
	if (diff === null) return undefined;
	const { changes } = diffStats(diff);
	if (draft) return changes === 0 ? "与已发布版本一致" : `${changes} 处变更待发布`;
	if (changes === 0) return `与 v${prev} 内容相同`;
	return `${changes} 处变更 · 相对 v${prev}`;
}

// ───────────────────────── 发布与回滚 ─────────────────────────

/**
 * 页头「发布 vN」能不能点：草稿与上一个已发布版本有差异时才能点；草稿的差异还没取到时先禁用；
 * 只有一个版本（还没有已发布版本）时可以点。
 */
export function canPublish(
	list: readonly VersionSummaryView[],
	draftDiff: DocumentDiff | null,
): boolean {
	if (list.length === 0) return false;
	if (list.length === 1) return true;
	return draftDiff !== null && !isEmptyDiff(draftDiff);
}

/**
 * 发布说明弹窗：控制面没有单独的发布动作（版本在编排画布里保存即生效），设计稿的主按钮点开说明这一点，
 * 与 04-F 的「导入节点包」弹窗同一做法。
 */
export const PUBLISH_NOTICE = {
	description:
		"控制面没有单独的发布动作：在编排画布里保存时，新版本立即成为最新版本，之后发起的运行都会使用它。",
	detail: (latest: number) => `v${latest} 已经是当前最新版本，运行会直接使用它。`,
	disabled: "与已发布版本一致，没有待发布的变更",
	close: "关闭",
} as const;

/** 回滚目标：对比左侧的版本（比右侧更早），只有 a < b 时才有「回滚到 v{a}」。 */
export function rollbackTarget(selection: VersionSelection): number | undefined {
	if (!selection.comparing) return undefined;
	const { a, b } = selection;
	if (a === undefined || b === undefined) return undefined;
	return a < b ? a : undefined;
}

export const rollbackLabel = (target: number): string => `回滚到 v${target}`;

/** 回滚按钮旁的提示：「回滚会以 v11 为基准新建 v13 草稿，不覆盖 v12。」 */
export const rollbackHint = (target: number, next: number, current: number): string =>
	`回滚会以 v${target} 为基准新建 v${next} 草稿，不覆盖 v${current}。`;

export const rollbackDialogTitle = (target: number): string => `回滚到版本 ${target}`;

export function rollbackDialogDescription(
	version: Pick<VersionSummaryView, "number" | "author" | "created_at">,
	next: number,
	now?: Date,
): TextPart[] {
	return [
		literal(`用版本 ${version.number}（`),
		untrusted(version.author),
		literal(
			` · ${formatDateTime(version.created_at, now)}）的内容生成新的版本 ${next}。历史版本保持不变。`,
		),
	];
}

export const ROLLBACK_COPY = {
	draftWarning: "本浏览器中有这个场景未保存的修改，回滚后会被放弃。",
	errorPrefix: "回滚失败：",
	pending: "回滚中…",
	confirm: (next: number) => `回滚为版本 ${next}`,
	done: (from: number, to: number) => `已用版本 ${from} 的内容生成版本 ${to}`,
} as const;

// ───────────────────────── 「旧能力 → 新入口」对照表 ─────────────────────────

export const VERSIONS_ENTRY_IDS = [
	"header",
	"version-list",
	"default-compare",
	"pick-ab",
	"diff-view",
	"more-versions",
	"publish",
	"restore",
	"version-url",
	"keyboard-nav",
	"canvases",
	"empty-state",
	"error-retry",
] as const;

type VersionsEntryId = (typeof VERSIONS_ENTRY_IDS)[number];

export interface VersionsEntryMapping {
	id: VersionsEntryId;
	old: string;
	now: string;
}

export const VERSIONS_ENTRY_MAP: readonly VersionsEntryMapping[] = [
	{
		id: "header",
		old: "页头标题是场景名，旁边写「版本历史」，右侧只有「打开编排画布」",
		now: "页头标题固定「版本历史」，副标题「场景名 · 当前 vN 草稿 · 已发布 vM · 共 N 个版本」；右侧「打开编排画布」+ 主按钮「发布 vN」",
	},
	{
		id: "version-list",
		old: "左侧版本列表（版本号、最新徽标、作者、时间），全部平铺、在 70vh 内滚动",
		now: "左侧时间线：1px 轨道、9px 圆点、352×76 版本卡（版本号 mono、草稿 / 已发布标签、时间与作者、一行变更摘要）；默认显示最近 5 个",
	},
	{
		id: "default-compare",
		old: "默认对比最新的两个版本（A = 上一个，B = 最新）",
		now: "默认选中当前草稿（最新版本），对比 已发布的上一个版本 → 当前草稿",
	},
	{
		id: "pick-ab",
		old: "每行右侧 A / B 按钮手动选择左右两个版本",
		now: "点时间线卡片选中：与它的上一个版本对比；URL 的 ?a=&b= 保留，任意两个版本仍可直接打开",
	},
	{
		id: "diff-view",
		old: "分组差异列表（旧值划线红、新值绿色）",
		now: "字段级并排 diff：旧值框 → 新值框，两列对齐（旧 312 / 新 292）；场景设置、节点、连线、注释框、布局逐项成行",
	},
	{
		id: "more-versions",
		old: "版本列表全部平铺，超出 70vh 内部滚动",
		now: "时间线默认显示最近 5 个；「查看更早 N 个版本」展开全部，可「收起更早版本」",
	},
	{
		id: "publish",
		old: "无（版本在场景编辑器里保存即生效）",
		now: "页头主按钮「发布 vN」；控制面没有单独的发布动作，点开说明「保存即生效」；与已发布版本一致时禁用",
	},
	{
		id: "restore",
		old: "行内「恢复版本 N」按钮 + 对话框「恢复版本 N」/「恢复为版本 N」",
		now: "diff 面板底部次按钮「回滚到 vN」+ 对话框「回滚到版本 N」/「回滚为版本 N」（危险操作用 danger 描边，不用实心红）；语义不变：用旧版本内容新建版本，不改写历史",
	},
	{
		id: "version-url",
		old: "地址栏 ?a=&b= 记录左右两个版本",
		now: "保留 ?a=&b=；点卡片写入 { a: 上一个版本, b: 选中的版本 }",
	},
	{
		id: "keyboard-nav",
		old: "无（列表里的按钮用 Tab 移动）",
		now: "时间线卡片可聚焦，↑/↓ 在相邻版本间移动并选中",
	},
	{
		id: "canvases",
		old: "只读画布默认收起，「对照画布 / 查看画布」展开后并排、节点带 data-mark 新增 / 修改 / 删除",
		now: "原样保留：section aria-label「画布」、对照 / 查看画布按钮、只读画布与节点级标记（data-mark 新增 / 修改 / 删除）",
	},
	{
		id: "empty-state",
		old: "空态「还没有保存过版本」+「打开编排画布」（页头不重复）",
		now: "原样保留",
	},
	{
		id: "error-retry",
		old: "「无法加载版本历史」+ 重试按钮",
		now: "原样保留",
	},
];
