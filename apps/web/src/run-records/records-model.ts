import { nodeStatusView, runStatusView, type StatusKind } from "#/components/status";
import { formatDateTime } from "#/lib/format";
import { nodeStatusDisplay } from "#/lib/node-status";
import { chainNameParts, nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";
import { type PaginationItem, paginationItems } from "@/components/ui/pagination";

/**
 * 04-C / 04-D 运行记录的纯函数：前端分页（后端 runListApi 没有 offset/总数，只有 limit，最多 500 条）、
 * 选中与键盘意图、详情面板摘要、当前节点一列的口径、空态 / 无结果文案。
 */

/** 运行记录每页条数（04-C：10 行/页）。 */
export const RECORDS_PAGE_SIZE = 10;
const RECORDS_RANGE_DAYS = 7;
export const RECORDS_RANGE_OPTIONS = [
	{ value: "all", label: "全部时间" },
	{ value: "7d", label: "近 7 天" },
] as const;
export type RecordsRange = "7d";
export type RecordsDensity = "comfortable" | "compact";
export const RECORDS_DENSITY_OPTIONS: readonly { value: RecordsDensity; label: string }[] = [
	{ value: "comfortable", label: "舒适" },
	{ value: "compact", label: "紧凑" },
];

export interface RecordsPageInfo {
	/** 收进 [1, pageCount] 之后的页码。 */
	page: number;
	pageCount: number;
	canPrev: boolean;
	canNext: boolean;
	/** 本页第一条的序号（从 1 起）；没有记录时是 0。 */
	from: number;
	to: number;
	total: number;
	items: PaginationItem[];
	summary: string;
}

/** 分页底卡左上的文案：「共 128 条运行 · 每页 10 条 · 第 1–10 条」；没有记录时只写「共 0 条运行 · 每页 10 条」。 */
export function recordsPagerSummary(
	total: number,
	page: number,
	pageSize = RECORDS_PAGE_SIZE,
): string {
	const safeTotal = Math.max(0, Math.trunc(total));
	if (safeTotal === 0) return `共 0 条运行 · 每页 ${pageSize} 条`;
	const from = (page - 1) * pageSize + 1;
	const to = Math.min(safeTotal, page * pageSize);
	return `共 ${safeTotal} 条运行 · 每页 ${pageSize} 条 · 第 ${from}–${to} 条`;
}

/** 页码窗口与禁用态：页码收进 [1, pageCount]；首页禁用上一页，末页禁用下一页，只有一页时两个都禁用。 */
export function recordsPage(
	total: number,
	page: number,
	pageSize = RECORDS_PAGE_SIZE,
): RecordsPageInfo {
	const safeTotal = Math.max(0, Math.trunc(total));
	const safeSize = Math.max(1, Math.trunc(pageSize));
	const pageCount = Math.max(1, Math.ceil(safeTotal / safeSize));
	const requested = Number.isFinite(page) ? Math.trunc(page) : 1;
	const clamped = Math.min(pageCount, Math.max(1, requested));
	const from = safeTotal === 0 ? 0 : (clamped - 1) * safeSize + 1;
	const to = Math.min(safeTotal, clamped * safeSize);
	return {
		page: clamped,
		pageCount,
		canPrev: clamped > 1,
		canNext: clamped < pageCount,
		from,
		to,
		total: safeTotal,
		items: paginationItems(clamped, pageCount),
		summary: recordsPagerSummary(safeTotal, clamped, safeSize),
	};
}

/** 当前页的记录与收进来的页码。 */
export function pageSlice<T>(
	items: readonly T[],
	page: number,
	pageSize = RECORDS_PAGE_SIZE,
): { items: T[]; page: number } {
	const info = recordsPage(items.length, page, pageSize);
	return {
		items: items.slice((info.page - 1) * pageSize, info.page * pageSize),
		page: info.page,
	};
}

/** 时间筛选（04-C「近 7 天」）：按开始时间算，不传时原样返回。 */
export function filterByRange<T extends Pick<RecordRun, "started_at">>(
	runs: readonly T[],
	range: RecordsRange | undefined,
	now: number,
): T[] {
	if (range === undefined) return [...runs];
	const since = now - RECORDS_RANGE_DAYS * 24 * 60 * 60 * 1000;
	return runs.filter((run) => Date.parse(run.started_at) >= since);
}

/** 04-D：点选同一行关掉面板，点选别的行换选中。 */
export function toggleSelected(current: string | undefined, id: string): string | undefined {
	return current === id ? undefined : id;
}

export type RowKeyIntent = "open-panel" | "close-panel" | "next" | "prev" | null;

/** 行上的键盘：空格开 / 关详情面板，Esc 关面板，↑/↓ 在行间移动选中；Enter 留给行里的链接进整屏监控。 */
export function rowKeyIntent(key: string, selected: boolean): RowKeyIntent {
	if (key === " " || key === "Spacebar") return selected ? "close-panel" : "open-panel";
	if (key === "Escape") return selected ? "close-panel" : null;
	if (key === "ArrowDown") return "next";
	if (key === "ArrowUp") return "prev";
	return null;
}

/** ↑/↓ 之后选中的行：当前没选中时 ↓ 去第一行、↑ 去最后一行；走到两端停住。 */
export function nextSelected(
	ids: readonly string[],
	current: string | undefined,
	step: 1 | -1,
): string | undefined {
	if (ids.length === 0) return undefined;
	const index = current === undefined ? -1 : ids.indexOf(current);
	if (index === -1) return step === 1 ? ids[0] : ids[ids.length - 1];
	return ids[Math.min(ids.length - 1, Math.max(0, index + step))];
}

export type PanelCloseFocus = { kind: "row"; id: string } | { kind: "heading" };

/** 关掉详情面板后焦点回到哪：打开它的那一行还在当前页就回到那一行，否则回到页面标题。 */
export function panelCloseFocusTarget(
	openerId: string | undefined,
	visibleIds: readonly string[],
): PanelCloseFocus {
	return openerId !== undefined && visibleIds.includes(openerId)
		? { kind: "row", id: openerId }
		: { kind: "heading" };
}

/** 运行记录的最小形状（RunListItem 结构上满足它；单测用最小的行）。 */
interface RecordRunFailure {
	chain_instance_id: string;
	chain_id: string;
	subflow: boolean;
	subflow_name?: string | undefined;
	node_id: string | null;
	display_name?: string | undefined;
	headline: string | null;
}

interface RecordRunActiveNode {
	chain_instance_id: string;
	node_id: string;
	display_name?: string | undefined;
	status: string;
	attempt: number;
	agent: string | null;
	started_at: string | null;
	progress: { current: number; total: number | null } | null;
}

interface RecordRunChain {
	id: string;
	chain_id: string;
	subflow: boolean;
	subflow_name?: string | undefined;
	status: string;
	nodes: readonly { node_id: string; status: string }[];
}

export interface RecordRun {
	id: string;
	orchestration_id: string;
	orchestration_name: string;
	orchestration_version: number;
	status: "running" | "success" | "failed" | "cancelled";
	cancelling: boolean;
	triggered_by: string;
	triggered_via: string | null;
	preset: { name: string } | null;
	started_at: string;
	ended_at: string | null;
	chains: readonly RecordRunChain[];
	active_nodes: readonly RecordRunActiveNode[];
	failures: readonly RecordRunFailure[];
}

/** 运行号（短）—— #4819 这样的显示取前 8 位。 */
export function runShortId(run: Pick<RecordRun, "id">): string {
	return run.id.slice(0, 8);
}

/** 当前节点一列（04-C）：运行中写正在进行的节点，结束了写结果摘要；失败的行另带失败原因一行（#812）。 */
export type CurrentNodeModel =
	| { kind: "active"; node: RecordRunActiveNode; label: string }
	| { kind: "text"; parts: TextPart[]; failureReason: string | null };

export function currentNodeModel(run: RecordRun): CurrentNodeModel {
	if (run.status === "running") {
		const [node] = run.active_nodes;
		if (node) {
			return { kind: "active", node, label: runStatusView(run.status).label };
		}
		return { kind: "text", parts: [fixed`等待节点`], failureReason: null };
	}
	if (run.status === "failed") {
		const [failure] = run.failures;
		const parts: TextPart[] = failure?.node_id
			? [
					...(failure.subflow ? [...chainNameParts(failure.subflow_name ?? null), fixed` / `] : []),
					...nodeNameParts({ node_id: failure.node_id, display_name: failure.display_name }),
				]
			: [fixed`运行失败`];
		return { kind: "text", parts, failureReason: failure?.headline ?? null };
	}
	if (run.status === "cancelled") {
		return { kind: "text", parts: [fixed`手动取消`], failureReason: null };
	}
	const nodes = run.chains.flatMap((chain) => chain.nodes);
	const done = nodes.filter((node) => nodeStatusDisplay(node.status)?.done).length;
	if (nodes.length === 0) return { kind: "text", parts: [fixed`没有节点`], failureReason: null };
	if (done === nodes.length) {
		return {
			kind: "text",
			parts: [untrusted(String(done)), fixed` 节点全部通过`],
			failureReason: null,
		};
	}
	return {
		kind: "text",
		parts: [
			fixed`已完成 `,
			untrusted(String(done)),
			fixed` / `,
			untrusted(String(nodes.length)),
			fixed` 个节点`,
		],
		failureReason: null,
	};
}

/** 04-D 详情面板的摘要卡：先给结论（哪个节点、什么错误），再给证据（失败原因）。 */
export interface RunPanelSummary {
	/** 摘要卡的色调：失败 danger、成功 ok、运行中 running、已取消 skipped。 */
	kind: "danger" | "ok" | "running" | "skipped";
	titleParts: TextPart[];
	descriptionParts: TextPart[];
	/** 摘要卡底部的等宽一行：失败链 / 节点；没有时 null。 */
	codeLine: string | null;
}

export function runPanelSummary(run: RecordRun): RunPanelSummary {
	if (run.status === "failed") {
		const [failure] = run.failures;
		const titleParts: TextPart[] = failure?.node_id
			? [
					fixed`失败于 `,
					...(failure.subflow ? [...chainNameParts(failure.subflow_name ?? null), fixed` / `] : []),
					...nodeNameParts({ node_id: failure.node_id, display_name: failure.display_name }),
				]
			: [fixed`运行失败`];
		const descriptionParts: TextPart[] = failure?.headline
			? [untrusted(failure.headline)]
			: [fixed`这次运行失败了，控制面没有留下错误信息。`];
		const codeLine = failure
			? [
					`chain=${failure.subflow ? `subflow:${failure.subflow_name ?? ""}` : "main"}`,
					`node=${failure.node_id ?? "unknown"}`,
					`failures=${run.failures.length}`,
				].join(" · ")
			: null;
		return { kind: "danger", titleParts, descriptionParts, codeLine };
	}
	if (run.status === "success") {
		const nodes = run.chains.flatMap((chain) => chain.nodes);
		const done = nodes.filter((node) => nodeStatusDisplay(node.status)?.done).length;
		return {
			kind: "ok",
			titleParts: [fixed`运行成功`],
			descriptionParts: [untrusted(String(done)), fixed` 节点全部通过`],
			codeLine: null,
		};
	}
	if (run.status === "cancelled") {
		return {
			kind: "skipped",
			titleParts: [fixed`已取消`],
			descriptionParts: [fixed`手动取消，未执行完的节点不会再派发。`],
			codeLine: null,
		};
	}
	const [node] = run.active_nodes;
	const descriptionParts: TextPart[] = run.cancelling
		? [fixed`正在取消：等执行中的任务收尾。`]
		: node
			? [
					fixed`正在执行 `,
					...nodeNameParts({ node_id: node.node_id, display_name: node.display_name }),
				]
			: [fixed`等待 Agent 执行下一个节点。`];
	return {
		kind: "running",
		titleParts: [fixed`运行中`],
		descriptionParts,
		codeLine: null,
	};
}

/** 「复制错误」写进剪贴板的文本：失败原因 + 失败节点（JSON）；不是失败时为 null。 */
export function runErrorCopyText(run: RecordRun): string | null {
	if (run.status !== "failed") return null;
	const [failure] = run.failures;
	return JSON.stringify({
		error: failure?.headline ?? null,
		node: failure?.node_id ?? null,
		display_name: failure?.display_name ?? null,
		chain: failure?.subflow ? (failure.subflow_name ?? null) : "main",
	});
}

/** 04-D 面板的 meta 一行：「触发人 周予 · 12-20 11:26 开始 · 耗时 1 分 36 秒」。 */
export function runPanelMeta(run: RecordRun, now: number): string {
	const end = run.ended_at ? Date.parse(run.ended_at) : now;
	const span = Math.max(0, end - Date.parse(run.started_at));
	const seconds = Math.round(span / 1000);
	const duration =
		seconds >= 60
			? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
			: `${(seconds / 10).toFixed(1)} 秒`;
	return `触发人 ${run.triggered_by} · ${formatDateTime(run.started_at)} 开始 · 耗时 ${duration}`;
}

/** 04-D 详情面板的节点清单：按链分组，每个节点带状态色与中文标签。 */
interface RunPanelNode {
	/** 列表 key（同一链里可能有重复的节点 ID）。 */
	key: string;
	node_id: string;
	status: string;
	kind: StatusKind;
	statusLabel: string;
}

export interface RunPanelChain {
	id: string;
	/** 子流程名；主链是 null。 */
	subflowName: string | null;
	nodes: RunPanelNode[];
}

export function runPanelChains(run: Pick<RecordRun, "chains">): RunPanelChain[] {
	return run.chains.map((chain) => ({
		id: chain.id,
		subflowName: chain.subflow ? (chain.subflow_name ?? null) : null,
		nodes: chain.nodes.map((node, index) => {
			const view = nodeStatusView(node.status);
			return {
				key: `${chain.id}:${index}:${node.node_id}`,
				node_id: node.node_id,
				status: node.status,
				kind: view.kind,
				statusLabel: view.label,
			};
		}),
	}));
}

/** 04-D 详情面板的四格计数：节点总数、通过（含已停止，按 lib/node-status 的 done）、失败、未执行。 */
export interface RunPanelStats {
	total: number;
	passed: number;
	failed: number;
	notRun: number;
}

export function runPanelStats(run: Pick<RecordRun, "chains">): RunPanelStats {
	let total = 0;
	let passed = 0;
	let failed = 0;
	let notRun = 0;
	for (const chain of run.chains) {
		for (const node of chain.nodes) {
			total += 1;
			if (nodeStatusDisplay(node.status)?.done) passed += 1;
			else if (node.status === "failed") failed += 1;
			else notRun += 1;
		}
	}
	return { total, passed, failed, notRun };
}

/** 失败运行的错误详情：完整的失败摘要与出错的位置（链、节点）；不是失败时是 null。 */
export interface RunPanelErrorDetail {
	headline: string | null;
	chain: string;
	nodeId: string | null;
	nodeLabel: string | null;
}

export function runPanelErrorDetail(
	run: Pick<RecordRun, "status" | "failures">,
): RunPanelErrorDetail | null {
	if (run.status !== "failed") return null;
	const [failure] = run.failures;
	if (!failure) return { headline: null, chain: "main", nodeId: null, nodeLabel: null };
	return {
		headline: failure.headline ?? null,
		chain: failure.subflow ? (failure.subflow_name ?? "子流程") : "main",
		nodeId: failure.node_id ?? null,
		nodeLabel: failure.display_name ?? failure.node_id ?? null,
	};
}

/** 空态 / 无结果（SPEC 5.7）：不写「暂无数据」。 */
export interface RecordsEmptyCopy {
	title: string;
	description: string;
}

export function recordsEmptyCopy(filtered: boolean): RecordsEmptyCopy {
	return filtered
		? { title: "没有匹配的运行", description: "换一个状态、场景或关键字试试。" }
		: { title: "还没有运行记录", description: "在场景卡片上点「运行」，记录会出现在这里。" };
}

/** 页头副标题（04-C / 04-D）：「<项目> · 全部场景的每次运行 · 共 N 条」或选中失败运行的摘要。 */
export function recordsSubtitleParts(
	projectName: string,
	total: number,
	selected: Pick<RecordRun, "id" | "orchestration_name" | "started_at"> | null,
): TextPart[] {
	if (selected) {
		return [
			untrusted(projectName),
			fixed` · 选中 #`,
			untrusted(runShortId(selected)),
			fixed` `,
			untrusted(selected.orchestration_name),
			fixed` · 失败于 `,
			untrusted(formatDateTime(selected.started_at)),
		];
	}
	return [
		untrusted(projectName),
		fixed` · 全部场景的每次运行 · 共 `,
		untrusted(String(total)),
		fixed` 条`,
	];
}
