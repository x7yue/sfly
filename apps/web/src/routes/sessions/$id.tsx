import { sessionsApi } from "@sfly/schema";
import { createFileRoute } from "@tanstack/react-router";
import { callApi } from "#/lib/api";
import { movedByIdToProject } from "#/lib/moved-route";

/** 按 ID 的旧地址（#499）：读出这个会话所在的项目，跳到 `/p/<项目>/…` 的同一页。 */
export const Route = createFileRoute("/sessions/$id")({
	beforeLoad: movedByIdToProject(
		"/p/$project/sessions/$id",
		async (id) => (await callApi(sessionsApi.get, { params: { id }, query: {} })).project,
	),
});
