import { createFileRoute, Outlet, useMatches } from "@tanstack/react-router";
import { AppShell } from "#/components/app-shell/AppShell";

/** 编排画布（#1402）：在壳层里，但内容区是画布凹槽、顶栏中间是画布控件的插槽。 */
const CANVAS_ROUTE = "/p/$project/_shell/orchestrations/$id";

/** 项目下带外壳（侧边栏 + 顶栏）的页面；编排画布用画布变体，运行监控等其它全屏页在 routes/p/$project/ 下，不带外壳。 */
export const Route = createFileRoute("/p/$project/_shell")({
	component: ShellLayout,
});

function ShellLayout() {
	const canvas = useMatches().some((m) => m.routeId === CANVAS_ROUTE);
	return (
		<AppShell variant={canvas ? "canvas" : "default"}>
			<Outlet />
		</AppShell>
	);
}
