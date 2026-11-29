import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Fragment, useEffect } from "react";
import { AppShell } from "#/components/app-shell/AppShell";
import { ProjectOverlays } from "#/components/app-shell/overlays";
import { NoProject } from "#/components/projects/NoProject";
import { rememberProject, useProjects } from "#/lib/project";

/**
 * 项目下的页面（#499）：地址是 `/p/<项目>/…`。这一层核对我能不能进这个项目（`GET /projects` 里有没有它），
 * 能进就记成「上次用的项目」；不能进（不存在、不是成员）就说明，并列出能进的项目。核对只是页面上的说明，不是授权：
 * 每个请求服务端照样检查，进不了的项目接口都是 404。地址是项目的唯一来源，状态也以它为键：项目一变，下面整棵页面重新挂载。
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
	// 以项目为键：换了项目（切换、浏览器后退）整棵页面和项目里的浮层（新建场景、运行抽屉）重新挂载，上一个项目的弹窗、
	// 表单草稿、一次性结果（刚签发的令牌原值）、列表的旧数据都丢掉，不会拿着这个项目的输入提交到另一个项目。
	return (
		<Fragment key={project}>
			<Outlet />
			<ProjectOverlays />
		</Fragment>
	);
}
