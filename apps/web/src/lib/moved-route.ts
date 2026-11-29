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
