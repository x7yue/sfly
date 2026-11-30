import { createFileRoute } from "@tanstack/react-router";
import { movedToProject } from "#/lib/moved-route";

/** 项目设置旧的地址（#499 之前的 `/projects/<项目>/…`）：跳到 `/p/<项目>/…`。 */
export const Route = createFileRoute("/projects/$project/secrets")({
	beforeLoad: ({ location, params }) =>
		movedToProject("/p/$project/secrets", () => params.project)({ location, params }),
});
