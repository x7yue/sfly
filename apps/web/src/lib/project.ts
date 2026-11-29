import { projectsApi, type Scope } from "@sfly/schema";
import { type QueryKey, useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { apiQuery } from "./api";
import { lastProject } from "./last-project";

export { DEFAULT_PROJECT, lastProject, rememberProject } from "./last-project";

/**
 * 页面所在的项目（#499）：地址里的 `/p/<项目>/…` 是唯一的来源（链接能直接分享，几个标签页各看各的）。
 * 不在项目下的页面（文档、个人令牌）和不带项目的旧地址用「上次用的项目」（浏览器里记着）：它只用来选跳转目标和侧边栏，
 * 不是服务端的状态，打开别的项目的链接不会改它以外的任何东西。
 */

/** 页面所在的项目：地址里的 `$project`；不在项目下的页面是上次用的项目。 */
export function useProject(): string {
	const params = useParams({ strict: false }) as { project?: string };
	return params.project ?? lastProject();
}

/** 我能进的项目（`GET /projects`），项目切换和项目的布局用。 */
export function useProjects() {
	return useQuery(apiQuery(projectsApi.list));
}

/**
 * 我此刻在页面所在的项目里有的范围（`GET /projects` 每项带的）：页面据此决定显示哪些操作。它只是少显示点不了的按钮，
 * 不是授权，每个请求服务端照样检查。还没取到时是空的（先不显示，取到了再显示）。
 */
export function useProjectScopes(): readonly Scope[] {
	const project = useProject();
	const projects = useProjects();
	return projects.data?.projects.find((p) => p.id === project)?.scopes ?? [];
}

/**
 * 列表的 `placeholderData`：同一个项目里换筛选、翻页时保留上一次的结果（不闪骨架），换了项目就不保留，等新项目的数据。
 * 上一次的查询是哪个项目看它的 query key（`[...key, { params: { project } }]`）。
 */
export function keepWithinProject(project: string) {
	return <T>(previous: T | undefined, previousQuery: { queryKey: QueryKey } | undefined) => {
		const vars = previousQuery?.queryKey.at(-1) as { params?: { project?: unknown } } | undefined;
		return vars?.params?.project === project ? previous : undefined;
	};
}
