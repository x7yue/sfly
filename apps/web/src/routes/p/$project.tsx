import { createFileRoute, Outlet } from "@tanstack/react-router";
import { useEffect } from "react";
import { AppShell } from "#/components/app-shell/AppShell";
import { NoProject } from "#/components/projects/NoProject";
import { rememberProject, useProjects } from "#/lib/project";

/**
 * 项目下的页面（#499）：地址是 `/p/<项目>/…`。这一层核对我能不能进这个项目（`GET /projects` 里有没有它），
 * 能进就记成「上次用的项目」；不能进（不存在、不是成员）就说明，并列出能进的项目。核对只是页面上的说明，不是授权：
 * 每个请求服务端照样检查，进不了的项目接口都是 404。
 */
export const Route = createFileRoute("/p/$project")({
	component: ProjectScope,
});

function ProjectScope() {
	const { project } = Route.useParams();
	const projects = useProjects();
	const allowed = projects.data?.projects.some((p) => p.id === project);
	useEffect(() => {
		if (allowed) rememberProject(project);
	}, [allowed, project]);
	if (projects.data && !allowed) {
		return (
			<AppShell>
				<NoProject project={project} projects={projects.data.projects} />
			</AppShell>
		);
	}
	return <Outlet />;
}
