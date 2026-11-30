import { useNavigate, useParams } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { ErrorState } from "#/components/feedback/states";
import { ApiError } from "./api";

/**
 * 按 ID 打开的资源属不属于地址里的那个（#499）：渲染资源和它的操作之前都要先过这一道。
 *
 * - 地址里的项目是唯一来源，可服务端按 ID 读资源不看地址里的项目（同一个人能进的两个项目，换个 ID 就能读到另一个项目的），
 *   所以按 ID 的详情页（场景、版本历史、运行监控、会话）只经 {@link InProject} 拿资源：读到了、属于这个项目才给出数据；
 *   属于别的项目就跳过去；还在读显示骨架；读失败（404 说不存在或看不到，别的错误可以重试）停在错误页。
 *   后三种都不渲染资源，也就没有保存、触发这些操作。页面自己的查询和它是同一个 query key，页面重读到的数据也经过这里。
 * - 不在路径里、由查询参数带进来的第二个 ID（画布的 `?run=`）同样要对着路径里的资源核对（{@link ownership} 换一个判断）。
 *
 * 路由的 `beforeLoad`（`lib/moved-route.ts` 的 `inItsProject`）在渲染之前先读一次、项目不同就跳，只为首屏少闪一下，不是保证。
 */
export type Ownership<T> =
	| { status: "pending" }
	| { status: "ok"; data: T }
	| { status: "elsewhere"; data: T }
	| { status: "error"; error: unknown; missing: boolean };

/** 一个查询读到的资源属不属于这里：`belongs` 判断（项目相同、运行属于这个场景……）。读到过就以数据为准，之后重读失败不影响。 */
export function ownership<T>(
	query: { data: T | undefined; error: unknown },
	belongs: (data: T) => boolean,
): Ownership<T> {
	if (query.data !== undefined) {
		return belongs(query.data)
			? { status: "ok", data: query.data }
			: { status: "elsewhere", data: query.data };
	}
	if (query.error) {
		return {
			status: "error",
			error: query.error,
			missing: query.error instanceof ApiError && query.error.status === 404,
		};
	}
	return { status: "pending" };
}

/**
 * 按 ID 的详情页的入口：`query` 是页面读资源的那个查询，`to` 是这一页的路由（属于别的项目时跳到那个项目下的同一页，查询参数照带）。
 * 资源属于地址里的项目才渲染 `children`。
 */
export function InProject<T extends { project: string }>({
	query,
	to,
	errorTitle,
	pending,
	frame = (node) => node,
	children,
}: {
	query: { data: T | undefined; error: unknown; refetch: () => unknown };
	to: string;
	errorTitle: string;
	/** 还在读（和跳到别的项目之前）显示的东西。 */
	pending: ReactNode;
	/** 错误页套在什么里面（全屏页铺满整个窗口）。 */
	frame?: (node: ReactNode) => ReactNode;
	children: (data: T) => ReactNode;
}) {
	const { project } = useParams({ strict: false }) as { project: string };
	const state = ownership(query, (data) => data.project === project);
	const navigate = useNavigate();
	const elsewhere = state.status === "elsewhere" ? state.data.project : undefined;
	useEffect(() => {
		if (elsewhere === undefined) return;
		void navigate({
			to: to as never,
			params: ((prev: Record<string, string>) => ({ ...prev, project: elsewhere })) as never,
			search: true as never,
			replace: true,
		});
	}, [elsewhere, navigate, to]);
	switch (state.status) {
		case "ok":
			return children(state.data);
		case "error":
			return frame(
				<ErrorState
					title={errorTitle}
					error={state.error}
					onRetry={state.missing ? undefined : () => void query.refetch()}
				/>,
			);
		default:
			return pending;
	}
}
