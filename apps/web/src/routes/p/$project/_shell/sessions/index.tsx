import { createFileRoute, redirect } from "@tanstack/react-router";

/** 助手页原来在 `/p/<项目>/sessions`，现在是项目首页（#553）：旧书签跳到首页，查询参数原样带过去。 */
export const Route = createFileRoute("/p/$project/_shell/sessions/")({
	beforeLoad: ({ params, location }) => {
		throw redirect({
			to: "/p/$project",
			params: { project: params.project },
			search: location.search as never,
			replace: true,
		});
	},
});
