import type { EnsureQueryDataOptions, QueryClient, QueryKey } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { lastProject } from "./project";

/**
 * 不带项目的旧地址（#499 之前的书签、飞书卡片和命令行打印的链接）跳到带项目的新地址 `/p/<项目>/…`，查询参数原样带过去。
 *
 * - 列表页（`/runs`、`/agents`……）：跳到上次用的项目（没有就是默认项目）；
 * - 按 ID 的页面（`/runs/<id>`、`/orchestrations/<id>`、`/sessions/<id>`）：先读出这个资源所在的项目（视图里的 `project`）再跳，
 *   读不到（不存在、看不到、没登录）就跳到上次用的项目，由那边的页面照常说明。
 */
export function movedToProject(to: string, project: () => string = lastProject) {
	return ({
		location,
		params,
	}: {
		location: { search: unknown };
		params: Record<string, string>;
	}) => {
		throw redirect({
			to: to as never,
			params: { ...params, project: project() } as never,
			search: location.search as never,
			replace: true,
		});
	};
}

/** 按 ID 的旧地址：读出资源所在的项目再跳（`read` 返回项目；失败时用上次用的项目）。 */
export function movedByIdToProject(to: string, read: (id: string) => Promise<string>) {
	return async ({
		location,
		params,
	}: {
		location: { search: unknown };
		params: { id: string };
	}) => {
		let project: string;
		try {
			project = await read(params.id);
		} catch {
			project = lastProject();
		}
		throw redirect({
			to: to as never,
			params: { id: params.id, project } as never,
			search: location.search as never,
			replace: true,
		});
	};
}

/**
 * 按 ID 的新地址（`/p/<项目>/runs/<id>` 这类）：先读出资源所在的项目，和地址里的项目不一样就跳到它真正的项目下的同一页，
 * 不在别的项目的外壳里显示它、提供操作（保存、触发都按 ID 落到资源自己的项目，页面上的项目却是另一个）。读用页面自己的那个查询
 * （同一个 query key，跳不跳都不多一次请求）；读不到（不存在、看不到）就留下，由页面照常说明。
 */
export function inItsProject<O extends { queryKey: QueryKey }>(
	to: string,
	read: (id: string) => O,
) {
	return async ({
		context,
		location,
		params,
	}: {
		context: { queryClient: QueryClient };
		location: { search: unknown };
		params: { id: string; project: string };
	}) => {
		let project: string;
		try {
			// 页面自己的查询选项（视图里都有 `project`）：类型上只取用得到的这一个字段。
			const options = read(params.id) as unknown as EnsureQueryDataOptions<{ project: string }>;
			project = (await context.queryClient.ensureQueryData(options)).project;
		} catch {
			return;
		}
		if (project === params.project) return;
		throw redirect({
			to: to as never,
			params: { ...params, project } as never,
			search: location.search as never,
			replace: true,
		});
	};
}
