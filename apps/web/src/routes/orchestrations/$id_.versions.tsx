import { orchestrationsApi } from "@sfly/schema";
import { createFileRoute } from "@tanstack/react-router";
import { callApi } from "#/lib/api";
import { movedByIdToProject } from "#/lib/moved-route";

/** 按 ID 的旧地址（#499）：读出这个场景所在的项目，跳到 `/p/<项目>/…` 的同一页。 */
export const Route = createFileRoute("/orchestrations/$id_/versions")({
	beforeLoad: movedByIdToProject(
		"/p/$project/orchestrations/$id/versions",
		async (id) => (await callApi(orchestrationsApi.get, { params: { id } })).project,
	),
});
