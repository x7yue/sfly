import { createFileRoute, redirect } from "@tanstack/react-router";

/** 控制台原来在 `/p/<项目>/dashboard`，现在是项目首页：旧书签跳到首页，查询参数原样带过去。 */
export const Route = createFileRoute("/p/$project/_shell/dashboard")({
	beforeLoad: ({ params, location }) => {
		throw redirect({
			to: "/p/$project",
			params: { project: params.project },
			search: location.search as never,
			replace: true,
		});
	},
});
