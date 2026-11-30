import { type ProjectView, projectsApi, type Scope } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "#/lib/api";

/**
 * 当前用户在一个项目里的范围：知道，或者不知道（和为什么不知道）。不知道时按没有权限处理（按钮不可用、写原因），
 * 不当作有权限、等服务端拒绝才知道。
 * - `loading`：「列出我能进的项目」（`GET /projects`）还没读到；
 * - `failed`：读失败了。**查询处于失败状态时一律是这个**，不管缓存里有没有上次读到的：先读成功、后台刷新失败时旧的范围
 *   可能已经不对了（被降级、移出）；
 * - `missing`：项目不在清单里（不是成员）。
 *
 * #945 也有按项目取范围的 hook（取不到时返回空数组）：两个 PR 后合的那个把它们统一成一个，口径用这里的「知道 / 不知道」。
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

/** 当前用户在 `project` 里的范围（{@link ProjectScopes}）。 */
export function useProjectScopes(project: string): ProjectScopes {
	const query = useQuery(apiQuery(projectsApi.list));
	return projectScopesFrom(query, project);
}
