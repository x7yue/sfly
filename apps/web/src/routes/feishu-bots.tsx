import { createFileRoute } from "@tanstack/react-router";
import { movedToProject } from "#/lib/moved-route";

/** 不带项目的旧地址（#499）：跳到上次用的项目下的同一页。 */
export const Route = createFileRoute("/feishu-bots")({
	beforeLoad: movedToProject("/p/$project/feishu-bots"),
});
