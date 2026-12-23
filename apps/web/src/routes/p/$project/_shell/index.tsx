import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "#/dashboard/Workspace";
import { PAGE } from "#/lib/copy";

/** 项目首页：工作台（03）。 */
export const Route = createFileRoute("/p/$project/_shell/")({
	staticData: { crumb: PAGE.dashboard },
	component: Workspace,
});
