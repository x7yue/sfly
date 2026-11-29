import { runsApi } from "@sfly/schema";
import { createFileRoute } from "@tanstack/react-router";
import { callApi } from "#/lib/api";
import { movedByIdToProject } from "#/lib/moved-route";

/** 按 ID 的旧地址（#499）：读出这个运行所在的项目，跳到 `/p/<项目>/…` 的同一页。 */
export const Route = createFileRoute("/runs/$id")({
	beforeLoad: movedByIdToProject(
		"/p/$project/runs/$id",
		async (id) => (await callApi(runsApi.get, { params: { id } })).project,
	),
});
