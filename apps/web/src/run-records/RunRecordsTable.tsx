import type { RunListItem } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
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
import { Truncate } from "@/components/ui/truncate";

type Row = RunListItem & { now: number };

/** 运行编号的链接（列定义在组件之外，项目在这里取页面所在的项目）。 */
function RunIdLink({ id }: { id: string }) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/runs/$id"
			params={{ project, id }}
			data-slot="run-id"
			data-list-primary
			className="font-mono text-mono font-medium text-(--primary) hover:underline"
		>
			{shortId(id)}
		</Link>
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
		<span className="flex min-w-0 items-center gap-1.5 text-caption text-ink-subtle">
			<NodeName node={node} className="truncate" />
			<span className="flex-none text-muted-foreground">{status}</span>
			<NodePrimaryMetric
				runId={run.id}
				entry={catalogEntry(catalog.data, node.chain_instance_id, node.node_id)}
				status={node.status}
				poll={LIVE_POLL_MS}
				variant="inline"
				className="min-w-0 flex-none text-caption"
				fallback={
					node.progress && (
						<span className="font-mono text-mono text-ink-subtle">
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
 * 正在聚焦的运行号链接不会被换掉（键盘空格开、关详情面板时焦点留在那一行）。
 */
type CellProps = { row: { original: Row } };

function IdCell({ row }: CellProps) {
	return <RunIdLink id={row.original.id} />;
}

function ScenarioCell({ row }: CellProps) {
	return (
		<div className="max-w-60">
			<ScenarioWithPreset name={row.original.orchestration_name} preset={row.original.preset} />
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
	return <ActionLink id={row.original.id} running={row.original.status === "running"} />;
}

/** 列定义：宽表 9 列（04-C），选中打开详情面板时收成 5 列（04-D）。 */
function buildColumns(narrow: boolean) {
	return dataColumns<Row>((col) => {
		const id = col.display({ id: "id", header: "运行号", meta: { width: "fit" }, cell: IdCell });
		const scenario = col.display({
			id: "scenario",
			header: "场景",
			meta: { width: "fit" },
			cell: ScenarioCell,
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
		if (narrow) return [id, scenario, status, duration, startedAt];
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
		const actions = col.display({
			id: "actions",
			header: "操作",
			meta: { width: "fit" },
			cell: ActionsCell,
		});
		return [id, scenario, version, status, duration, triggeredBy, startedAt, current, actions];
	});
}

const WIDE_COLUMNS = buildColumns(false);
const NARROW_COLUMNS = buildColumns(true);

/** 操作列的链接需要项目名：表格里用 route 参数。 */
function ActionLink({ id, running }: { id: string; running: boolean }) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/runs/$id"
			params={{ project, id }}
			className="text-body text-(--primary) hover:underline"
			onClick={(event) => event.stopPropagation()}
		>
			{running ? "详情" : "查看"}
		</Link>
	);
}

/** 04-C / 04-D 的单表：行可选中（右侧详情面板），运行号与「详情/查看」进入 02 运行监控。 */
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
	);
}
