import { createFileRoute } from "@tanstack/react-router";
import { Dashboard } from "#/dashboard/Dashboard";
import { PAGE } from "#/lib/copy";

/** 项目首页：控制台。 */
export const Route = createFileRoute("/p/$project/_shell/")({
	staticData: { crumb: PAGE.dashboard },
	component: Dashboard,
});
