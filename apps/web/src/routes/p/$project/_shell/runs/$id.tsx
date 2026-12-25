import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MESSAGE, TERM } from "#/lib/copy";
import { InProject } from "#/lib/in-project";
import { inItsProject } from "#/lib/moved-route";
import { runViewQuery } from "#/monitor/live-run";
import { MonitorPage } from "#/monitor/MonitorPage";
import { RunMonitorPage } from "#/monitor/RunMonitorPage";
import { MonitorSearch } from "#/monitor/run-link";

/**
 * 运行监控页（#1403 切片 1）：在壳层的画布凹槽里（`_shell.tsx` 的画布变体），顶栏三态 + 只读画布 + 检查器。
 * 旧版全屏监控（时间线 + logs/actions/attempts/io/artifacts 五个页签）仍可达：地址带 `?view=`、`?node=`、`?tab=`
 * 或 `?at=` 时渲染原来的 MonitorPage（它自己处理这些参数）。
 * 地址参数 `node`、`tab`、`at` 见 run-link.ts：`runMonitorLink` 生成这样的链接。
 */
export const Route = createFileRoute("/p/$project/_shell/runs/$id")({
	// 资源不在地址里的项目时，跳到它所在的项目（#499）。
	beforeLoad: inItsProject("/p/$project/runs/$id", runViewQuery),
	validateSearch: MonitorSearch,
	component: MonitorRoute,
});

function MonitorRoute() {
	const { id } = Route.useParams();
	const address = Route.useSearch();
	// 运行属于地址里的项目才挂运行监控（它再开事件流）；这里只读运行视图，不订阅。
	const run = useQuery(runViewQuery(id));
	const legacy =
		address.view !== undefined ||
		address.node !== undefined ||
		address.tab !== undefined ||
		address.at !== undefined;
	return (
		<InProject
			query={run}
			to="/p/$project/runs/$id"
			errorTitle={MESSAGE.loadFailed(TERM.run)}
			pending={
				<output
					aria-label={MESSAGE.loading}
					className={
						legacy
							? "fixed inset-0 grid place-items-center bg-background text-body text-muted-foreground"
							: "absolute inset-0 grid place-items-center bg-surface-inset text-body text-muted-foreground"
					}
				>
					{MESSAGE.loading}
				</output>
			}
			frame={(node) => (
				<div
					className={
						legacy
							? "fixed inset-0 overflow-auto bg-background p-6"
							: "absolute inset-0 overflow-auto bg-background p-6"
					}
				>
					{node}
				</div>
			)}
		>
			{() =>
				legacy ? (
					<MonitorPage key={id} runId={id} address={address} />
				) : (
					<RunMonitorPage key={id} runId={id} address={address} />
				)
			}
		</InProject>
	);
}
