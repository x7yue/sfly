import { createFileRoute } from "@tanstack/react-router";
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
	return <MonitorPage key={id} runId={id} address={address} />;
}
