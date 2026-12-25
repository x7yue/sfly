import { dashboardApi, runListApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { useOverlays } from "#/components/app-shell/overlays";
import { ErrorState } from "#/components/feedback/states";
import { Page, PageHeader } from "#/components/page";
import { apiQuery } from "#/lib/api";
import { MESSAGE } from "#/lib/copy";
import { LIVE_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { Skeleton } from "@/components/ui/skeleton";
import { WorkspaceView } from "./WorkspaceView";
import {
	attentionRuns,
	kpiCards,
	recentRunRows,
	WORKSPACE_TITLE,
	workspacePhase,
} from "./workspace-model";

/** 最近运行表要取的运行数：只展示前 6 行，多取一些用于确认顺序与刷新。 */
const RECENT_RUNS_FETCH = 20;

/**
 * 03 工作台。数据：控制台概览（两态判定、最近 24 小时的运行统计、Agent 槽位、失败运行）
 * + 运行列表（最近运行表）。KPI、状态分布与右侧信息轨都直接用接口里已有的数字，不再留占位口径。
 */
export function Workspace() {
	const project = useProject();
	const overlays = useOverlays();
	const dashboard = useQuery({
		...apiQuery(dashboardApi.get, { params: { project } }),
		refetchInterval: LIVE_POLL_MS,
	});
	const data = dashboard.data;
	const phase = workspacePhase(data?.setup);
	const runs = useQuery({
		...apiQuery(runListApi.list, { params: { project }, query: { limit: RECENT_RUNS_FETCH } }),
		refetchInterval: LIVE_POLL_MS,
		enabled: phase === "overview",
	});

	if (!data) {
		return (
			<Page>
				<PageHeader title={WORKSPACE_TITLE} />
				{dashboard.isError ? (
					<ErrorState
						title="无法加载工作台数据"
						error={dashboard.error}
						onRetry={() => void dashboard.refetch()}
					/>
				) : (
					<output aria-label={MESSAGE.loading} aria-busy="true" className="flex flex-col gap-4">
						<div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
							{[0, 1, 2, 3].map((i) => (
								<Skeleton key={i} className="h-28 w-full rounded-xl" />
							))}
						</div>
						<Skeleton className="h-72 w-full rounded-xl" />
					</output>
				)}
			</Page>
		);
	}

	// 副文只放平台生成的运行号：场景名是成员写的文字，不进纯文字副文（KPI 卡里不经 UntrustedParts）。
	const active = phase === "overview" ? data.running_runs[0] : undefined;
	const runningLabel = active ? `#${active.id.replace(/-/g, "").slice(0, 4)}` : undefined;
	const actions = {
		newScenario: () => overlays.project?.newScenario(),
		retry: (row: { orchestrationId: string; scenarioName: string }) =>
			overlays.project?.runScenario({
				id: row.orchestrationId,
				name: row.scenarioName,
				description: "",
			}),
	};
	return (
		<WorkspaceView
			phase={phase ?? "first-use"}
			project={project}
			generatedAt={data.generated_at}
			setup={data.setup}
			kpis={kpiCards({
				running: data.runs.running,
				runningLabel,
				stats: data.runs,
				ended: data.recent_ended,
			})}
			stats={data.runs}
			agents={data.agents}
			attention={attentionRuns(data.recent_ended)}
			rows={recentRunRows(runs.data?.runs ?? [], Date.now())}
			runsLoading={runs.isPending}
			actions={actions}
		/>
	);
}
