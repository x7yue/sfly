import type { RunListItem } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { createContext, useContext, useMemo } from "react";
import { DataTable, dataColumns } from "#/components/data-table";
import { NodeName } from "#/components/node-name";
import { nodeStatusView, runStatusView, StatusCapsule } from "#/components/status";
import { ViaTag } from "#/components/via-tag";
import { DURATION_LABEL } from "#/lib/copy";
import { formatDateTime, formatProgress, formatSpan, shortId } from "#/lib/format";
import { LIVE_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { NodePrimaryMetric } from "#/metrics/PrimaryMetric";
import { catalogEntry } from "#/metrics/use-primary-metric";
import { useMetricCatalog } from "#/monitor/use-run-metrics";
import { ScenarioWithPreset } from "#/presets/ScenarioWithPreset";
import { currentNodeModel, rowKeyIntent } from "#/run-records/records-model";
import { Button } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/ui/icon";
import { Truncate } from "@/components/ui/truncate";

type Row = RunListItem & { now: number };

/** 选中回调经 context 传给模块顶层的单元格组件（列定义保持不变，切换列时不重建单元格）。 */
const SelectContext = createContext<(id: string) => void>(() => {});

/**
 * 运行号：列表里的**选中**入口（打开右侧诊断面板），不跳页。
 * 进入运行监控页只走最后一列的「监控」链接，两个入口语义分开。
 */
function RunIdButton({ id }: { id: string }) {
	const onSelect = useContext(SelectContext);
	return (
		<Button
			type="button"
			variant="link"
			size="sm"
			data-slot="run-id"
			data-list-primary
			aria-label={shortId(id)}
			onClick={() => onSelect(id)}
			// `link` 变体自带 `h-auto!`（加粗重要），这里要压回控件高度档 24（h-6），所以同样带 `!`。
			className="h-6! px-0 font-mono text-mono font-medium text-(--primary) no-underline hover:underline"
		>
			{shortId(id)}
		</Button>
	);
}

/** 运行中行的当前节点：节点名 + 状态 + 主指标（有）或进度；一行放不下就截断。 */
function ActiveNodeCell({ run }: { run: Row }) {
	const node = run.active_nodes[0];
	const signature = node ? `${node.chain_instance_id}/${node.node_id}:${node.status}` : "";
	const catalog = useMetricCatalog(run.id, signature, !!node);
	if (!node) return <span className="text-caption text-muted-foreground">等待节点</span>;
	const status = nodeStatusView(node.status).label;
	return (
		// 整行只在当前节点单元格里裁切（overflow-hidden）：节点名、状态、主指标或进度再多也不越出这一格、压到右边的「监控」上。
		<span className="flex min-w-0 items-center gap-2 overflow-hidden text-caption text-ink-subtle">
			<NodeName node={node} className="truncate" />
			<span className="flex-none text-muted-foreground">{status}</span>
			<NodePrimaryMetric
				runId={run.id}
				entry={catalogEntry(catalog.data, node.chain_instance_id, node.node_id)}
				status={node.status}
				poll={LIVE_POLL_MS}
				variant="inline"
				className="min-w-0 shrink overflow-hidden text-caption"
				fallback={
					node.progress && (
						<span className="min-w-0 truncate font-mono text-mono text-ink-subtle">
							{formatProgress(node.progress.current, node.progress.total, " / ")}
						</span>
					)
				}
			/>
		</span>
	);
}

/** 当前节点列：运行中显示活动节点；其余显示结果摘要（失败时带节点名与失败原因属性）。 */
function CurrentNodeCell({ run }: { run: Row }) {
	const model = currentNodeModel(run);
	if (model.kind === "active") return <ActiveNodeCell run={run} />;
	const failure = model.failureReason;
	return (
		<div className="flex min-w-0" data-failure-reason={failure ?? undefined}>
			<Truncate parts={model.parts} className="text-caption text-ink-subtle" />
		</div>
	);
}

/**
 * 单元格组件都定义在模块顶层：宽表与窄表共用同一批组件引用，切换列时 React 原地更新而不是重建单元格，
 * 正在聚焦的运行号按钮不会被换掉（键盘空格开、关详情面板时焦点留在那一行）。
 */
type CellProps = { row: { original: Row } };

function IdCell({ row }: CellProps) {
	return <RunIdButton id={row.original.id} />;
}

function ScenarioCell({ row }: CellProps) {
	return (
		<div className="max-w-60">
			<ScenarioWithPreset name={row.original.orchestration_name} preset={row.original.preset} />
		</div>
	);
}

/** 面板打开（窄表）时的场景列：场景名下面一行是触发人与来源，替代被收起的「触发人」列。 */
function NarrowScenarioCell({ row }: CellProps) {
	const run = row.original;
	return (
		<div className="flex min-w-0 max-w-60 flex-col gap-1">
			<ScenarioWithPreset name={run.orchestration_name} preset={run.preset} />
			<span className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
				<span className="truncate">{run.triggered_by}</span>
				<ViaTag via={run.triggered_via} className="text-muted-foreground" />
			</span>
		</div>
	);
}

function StatusCell({ row }: CellProps) {
	const view = runStatusView(row.original.status, { cancelling: row.original.cancelling });
	return (
		<span data-status={row.original.status} className="inline-flex">
			<StatusCapsule kind={view.kind} label={view.label} />
		</span>
	);
}

function DurationCell({ row }: CellProps) {
	const run = row.original;
	const end = run.ended_at ? Date.parse(run.ended_at) : run.now;
	return <>{formatSpan(end - Date.parse(run.started_at), !run.ended_at)}</>;
}

function StartedAtCell({ row }: CellProps) {
	return <>{formatDateTime(row.original.started_at)}</>;
}

function VersionCell({ row }: CellProps) {
	return <>v{row.original.orchestration_version}</>;
}

function TriggeredByCell({ row }: CellProps) {
	return (
		<>
			{row.original.triggered_by}
			<ViaTag via={row.original.triggered_via} className="text-muted-foreground" />
		</>
	);
}

function CurrentCell({ row }: CellProps) {
	return <CurrentNodeCell run={row.original} />;
}

function ActionsCell({ row }: CellProps) {
	return <MonitorLink id={row.original.id} />;
}

/** 列定义：宽表 9 列（04-C）；选中打开详情面板时收成 6 列（04-D），保留操作列。 */
function buildColumns(narrow: boolean) {
	return dataColumns<Row>((col) => {
		const id = col.display({ id: "id", header: "运行号", meta: { width: "fit" }, cell: IdCell });
		const scenario = col.display({
			id: "scenario",
			header: "场景",
			meta: narrow ? { width: "grow" } : { width: "fit" },
			cell: narrow ? NarrowScenarioCell : ScenarioCell,
		});
		const status = col.display({
			id: "status",
			header: "状态",
			meta: { width: "fit" },
			cell: StatusCell,
		});
		const duration = col.display({
			id: "duration",
			header: DURATION_LABEL,
			meta: { width: "fit", className: "font-mono text-mono text-foreground" },
			cell: DurationCell,
		});
		const startedAt = col.display({
			id: "started_at",
			header: "开始时间",
			meta: { width: "fit", className: "font-mono text-mono text-muted-foreground" },
			cell: StartedAtCell,
		});
		const actions = col.display({
			id: "actions",
			header: narrow ? "监控" : "操作",
			meta: { width: "fit" },
			cell: ActionsCell,
		});
		if (narrow) return [id, scenario, status, duration, startedAt, actions];
		const version = col.display({
			id: "version",
			header: "版本",
			meta: { width: "fit", className: "font-mono text-mono text-muted-foreground" },
			cell: VersionCell,
		});
		const triggeredBy = col.display({
			id: "triggered_by",
			header: "触发人",
			meta: { width: "fit", className: "text-body text-ink-subtle" },
			cell: TriggeredByCell,
		});
		const current = col.display({
			id: "current",
			header: "当前节点",
			meta: { width: "grow" },
			cell: CurrentCell,
		});
		return [id, scenario, version, status, duration, triggeredBy, startedAt, current, actions];
	});
}

const WIDE_COLUMNS = buildColumns(false);
const NARROW_COLUMNS = buildColumns(true);

/** 操作列的「监控」链接：进入运行监控页（整页跳转），和行选中看诊断面板分开。 */
function MonitorLink({ id }: { id: string }) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/runs/$id"
			params={{ project, id }}
			title="进入运行监控"
			className="inline-flex items-center gap-1 rounded-md text-body font-medium text-(--primary) no-underline hover:underline"
			onClick={(event) => event.stopPropagation()}
		>
			监控
			<ChevronRightIcon className="size-4" />
		</Link>
	);
}

/** 04-C / 04-D 的单表：行与运行号是选中（右侧诊断面板），最后一列「监控」进入运行监控页。 */
export function RunRecordsTable({
	runs,
	now,
	selectedId,
	narrow,
	compact,
	onSelect,
	onClose,
	onMove,
}: {
	runs: readonly RunListItem[];
	now: number;
	selectedId: string | null;
	narrow: boolean;
	compact: boolean;
	onSelect: (id: string) => void;
	onClose: () => void;
	onMove: (from: string, step: 1 | -1) => void;
}) {
	const data = useMemo(() => runs.map((run) => ({ ...run, now })), [runs, now]);
	const columns = narrow ? NARROW_COLUMNS : WIDE_COLUMNS;
	return (
		<SelectContext.Provider value={onSelect}>
			<DataTable
				aria-label="历史运行"
				columns={columns}
				data={data}
				rowKey={(run) => run.id}
				rowProps={(row) => {
					const run = row.original;
					const selected = run.id === selectedId;
					return {
						"data-list-item": "",
						"data-run-id": run.id,
						"aria-selected": selected,
						...(selected ? { "data-state": "selected" } : {}),
						density: compact ? "compact" : "comfortable",
						className: "cursor-pointer whitespace-nowrap",
						onClick: (event) => {
							if ((event.target as HTMLElement).closest("a, button")) return;
							onSelect(run.id);
						},
						onKeyDown: (event) => {
							const intent = rowKeyIntent(event.key, selected);
							if (intent === null) return;
							if (intent === "open-panel") {
								event.preventDefault();
								onSelect(run.id);
							} else if (intent === "close-panel") {
								event.preventDefault();
								onClose();
							} else {
								event.preventDefault();
								onMove(run.id, intent === "next" ? 1 : -1);
							}
						},
					};
				}}
			/>
		</SelectContext.Provider>
	);
}
