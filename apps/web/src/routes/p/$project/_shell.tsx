import { createFileRoute, Outlet } from "@tanstack/react-router";
import { AppShell } from "#/components/app-shell/AppShell";

/** 项目下带外壳（侧边栏 + 顶栏）的页面；全屏页（编排画布、运行监控）在 routes/p/$project/ 下，不带外壳。 */
export const Route = createFileRoute("/p/$project/_shell")({
	component: () => (
		<AppShell>
			<Outlet />
		</AppShell>
	),
});
