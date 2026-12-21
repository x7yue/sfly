import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MESSAGE, TERM } from "#/lib/copy";
import { InProject } from "#/lib/in-project";
import { inItsProject } from "#/lib/moved-route";
import { runViewQuery } from "#/monitor/live-run";
import { MonitorPage } from "#/monitor/MonitorPage";
import { MonitorSearch } from "#/monitor/run-link";

/**
 * 运行监控页（全屏，不带外壳）：实时或回看某次运行。地址参数 `node`、`tab`、`at` 见 run-link.ts：
 * 打开时选中节点、切到底部页签、日志定位到某一刻；`runMonitorLink` 生成这样的链接。
 */
export const Route = createFileRoute("/p/$project/runs/$id")({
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
	return (
		<InProject
			query={run}
			to="/p/$project/runs/$id"
			errorTitle={MESSAGE.loadFailed(TERM.run)}
			pending={
				<output
					aria-label={MESSAGE.loading}
					className="fixed inset-0 grid place-items-center bg-bg text-body text-fg-3"
				>
					{MESSAGE.loading}
				</output>
			}
			frame={(node) => <div className="fixed inset-0 overflow-auto bg-bg p-6">{node}</div>}
		>
			{() => <MonitorPage key={id} runId={id} address={address} />}
		</InProject>
	);
}
