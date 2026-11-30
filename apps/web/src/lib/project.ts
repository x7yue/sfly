import { type ProjectView, projectsApi, type Scope } from "@sfly/schema";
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
 * 当前用户在一个项目里的范围（`GET /projects` 每项带的）：知道，或者不知道（和为什么不知道）。页面据此决定显示哪些操作、
 * 按钮能不能点；它不是授权，每个请求服务端照样检查。不知道时按没有处理（不显示、不可用并写原因），不当作有、等服务端拒绝才知道：
 * - `loading`：「列出我能进的项目」还没读到；
 * - `failed`：读失败了。**查询处于失败状态时一律是这个**，不管缓存里有没有上次读到的：先读成功、后台刷新失败时旧的范围
 *   可能已经不对了（被降级、移出）；
 * - `missing`：项目不在清单里（不是成员）。
 */
export type ProjectScopes =
	| { known: true; scopes: readonly Scope[] }
	| { known: false; why: "loading" | "failed" | "missing" };

/** 从查询的状态和数据得出（纯函数，hook 和测试共用）。 */
export function projectScopesFrom(
	query: {
		status: "pending" | "error" | "success";
		data?: { projects: readonly Pick<ProjectView, "id" | "scopes">[] } | undefined;
	},
	project: string,
): ProjectScopes {
	if (query.status === "error") return { known: false, why: "failed" };
	if (query.data === undefined) return { known: false, why: "loading" };
	const found = query.data.projects.find((item) => item.id === project);
	return found === undefined
		? { known: false, why: "missing" }
		: { known: true, scopes: found.scopes };
}

/** 当前用户在 `project` 里的范围（{@link ProjectScopes}）；不给是页面所在的项目。 */
export function useProjectScopes(project?: string): ProjectScopes {
	const here = useProject();
	return projectScopesFrom(useProjects(), project ?? here);
}

/** 知道有这个范围：不知道（还没读到、读失败了、不在项目里）按没有。 */
export const hasScope = (scopes: ProjectScopes, scope: Scope): boolean =>
	scopes.known && scopes.scopes.includes(scope);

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
