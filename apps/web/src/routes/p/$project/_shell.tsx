import { createFileRoute, Outlet, useMatches, useSearch } from "@tanstack/react-router";
import { AppShell } from "#/components/app-shell/AppShell";

/** 编排画布（#1402）：在壳层里，但内容区是画布凹槽、顶栏中间是画布控件的插槽。 */
const CANVAS_ROUTE = "/p/$project/_shell/orchestrations/$id";
/** 运行监控（#1403）：同样套画布凹槽，顶栏是运行监控的三态顶栏。 */
const RUN_MONITOR_ROUTE = "/p/$project/_shell/runs/$id";

/** 项目下带外壳（侧边栏 + 顶栏）的页面；编排画布与运行监控用画布变体。 */
export const Route = createFileRoute("/p/$project/_shell")({
	component: ShellLayout,
});

function ShellLayout() {
	const matches = useMatches();
	const runMonitor = matches.some((m) => m.routeId === RUN_MONITOR_ROUTE);
	// 旧版全屏监控（时间线 + 五页签）保留在 `?view=`、`?node=`、`?tab=` 或 `?at=` 入口下：它不带外壳，和以前一样铺满视口。
	const search = useSearch({ strict: false }) as {
		view?: unknown;
		node?: unknown;
		tab?: unknown;
		at?: unknown;
	};
	if (
		runMonitor &&
		(search.view !== undefined ||
			search.node !== undefined ||
			search.tab !== undefined ||
			search.at !== undefined)
	) {
		return <Outlet />;
	}
	const canvas = matches.some((m) => m.routeId === CANVAS_ROUTE) || runMonitor;
	return (
		<AppShell variant={canvas ? "canvas" : "default"}>
			<Outlet />
		</AppShell>
	);
}
