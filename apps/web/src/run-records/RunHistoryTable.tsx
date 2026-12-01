import type { RunListItem } from "@sfly/schema";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { ChainBars, listChainLabel } from "#/components/chain-progress";
import { DataTable, dataColumns } from "#/components/data-table";
import { runStatusView, StatusPill } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { ViaTag } from "#/components/via-tag";
import { DURATION_LABEL } from "#/lib/copy";
import { formatDateTime, formatSpan, shortId } from "#/lib/format";
import { useProject } from "#/lib/project";
import { nodeNameParts } from "#/lib/run-names";
import { fixed, type TextPart, untrusted } from "#/lib/untrusted-text";
import { ScenarioWithPreset } from "#/presets/ScenarioWithPreset";
import { Truncate } from "@/components/ui/truncate";

/** 表格里最多画几条链，其余只计数，保证行高一致。 */
const MAX_TABLE_CHAINS = 2;

/** 运行编号的链接（列定义在组件之外，项目在这里取页面所在的项目）。 */
function RunIdLink({ id }: { id: string }) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/runs/$id"
			params={{ project, id }}
			data-slot="run-id"
			data-list-primary
			className="text-fg-1 hover:underline"
		>
			{shortId(id)}
		</Link>
	);
}

/** 历史运行的列（原型 viewRuns 的表格）；now 是计算进行中耗时的当前时间。 */
const columns = dataColumns<RunListItem & { now: number }>((col) =>
	col.columns([
		col.display({
			id: "id",
			header: "运行",
			meta: { width: "fit", className: "font-mono" },
			cell: ({ row }) => <RunIdLink id={row.original.id} />,
		}),
		col.display({
			id: "scenario",
			header: "场景",
			// 按内容定宽（#812）：场景名一般很短；太长的截到 20rem，悬停看全文。
			meta: { width: "fit" },
			cell: ({ row }) => (
				<div className="max-w-80">
					<ScenarioWithPreset name={row.original.orchestration_name} preset={row.original.preset} />
				</div>
			),
		}),
		col.display({
			id: "status",
			header: "状态",
			// 状态吃掉多出来的宽度：失败的行下面还有失败原因的一行（#812）。
			meta: { width: "grow" },
			cell: ({ row }) => {
				const reason = failureReason(row.original);
				return (
					<div className="flex min-w-0 flex-col items-start gap-0.5">
						<StatusPill kind={runStatusView(row.original.status).kind}>
							<UntrustedParts parts={statusText(row.original)} />
						</StatusPill>
						{reason && (
							<div data-failure-reason className="flex w-full min-w-0">
								<Truncate className="text-xs text-fg-3" parts={[untrusted(reason)]} />
							</div>
						)}
					</div>
				);
			},
		}),
		col.display({
			id: "progress",
			header: "进度",
			meta: { width: "fit" },
			cell: ({ row }) => <ChainBars chains={row.original.chains} max={MAX_TABLE_CHAINS} />,
		}),
		col.display({
			id: "version",
			header: "版本",
			meta: { width: "fit", className: "font-mono" },
			cell: ({ row }) => `v${row.original.orchestration_version}`,
		}),
		col.display({
			id: "triggered_by",
			header: "触发人",
			meta: { width: "fit" },
			cell: ({ row }) => (
				<>
					{row.original.triggered_by}
					<ViaTag
						via={row.original.triggered_via}
						session={row.original.session}
						className="text-fg-3"
					/>
				</>
			),
		}),
		col.display({
			id: "started_at",
			header: "开始",
			meta: { width: "fit", className: "font-mono text-xs text-fg-2" },
			cell: ({ row }) => formatDateTime(row.original.started_at),
		}),
		col.display({
			id: "duration",
			header: DURATION_LABEL,
			meta: { width: "fit", className: "text-right font-mono", headClassName: "text-right" },
			cell: ({ row }) => {
				const run = row.original;
				const end = run.ended_at ? Date.parse(run.ended_at) : run.now;
				return formatSpan(end - Date.parse(run.started_at), !run.ended_at);
			},
		}),
	]),
);

/**
 * 历史运行（原型 viewRuns 的表格，TanStack Table）：编号、场景、状态（与失败节点同一行，失败的行下面一行是失败原因）、各链进度、
 * 版本、触发人、开始时间、耗时。场景列按内容定宽，状态列吃掉多出来的宽度（#812）。点整行进入运行监控（编号是可聚焦的链接）。
 */
export function RunHistoryTable({ runs, now }: { runs: RunListItem[]; now: number }) {
	const project = useProject();
	const navigate = useNavigate();
	const data = useMemo(() => runs.map((run) => ({ ...run, now })), [runs, now]);
	return (
		<DataTable
			aria-label="历史运行"
			columns={columns}
			data={data}
			rowKey={(run) => run.id}
			rowProps={(row) => ({
				"data-list-item": "",
				className: "h-12 cursor-pointer whitespace-nowrap has-[:focus-visible]:bg-fg-1/3",
				onClick: (event) => {
					if ((event.target as HTMLElement).closest("a")) return;
					void navigate({ to: "/p/$project/runs/$id", params: { project, id: row.original.id } });
				},
			})}
		/>
	);
}

/**
 * 失败的运行的失败原因：第一个失败的节点的错误信息的一行（控制面打过码、截过，`failures[].headline`）；不是失败、没有原因时为 null。
 * 列宽不够时截断，悬停看这一行的全文。
 */
function failureReason(run: RunListItem): string | null {
	if (run.status !== "failed") return null;
	return run.failures[0]?.headline ?? null;
}

/**
 * 状态文字；失败时带上第一个失败的节点（子流程里的节点带上子流程名）：`failures` 按失败的先后排，第一项就是它所在的链，
 * 和控制台、运行监控的页头是同一个节点。
 */
function statusText(run: RunListItem): TextPart[] {
	const label = untrusted(runStatusView(run.status).label);
	if (run.status !== "failed") return [label];
	const [failure] = run.failures;
	if (!failure?.node_id) return [label];
	// 子流程名、显示名称、节点 ID 是成员写的：各自是一段（#714）。
	return [
		label,
		fixed` · `,
		...(failure.subflow ? [...listChainLabel(failure), fixed` / `] : []),
		...nodeNameParts({ node_id: failure.node_id, display_name: failure.display_name }),
	];
}
