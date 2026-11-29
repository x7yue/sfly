import { sessionsApi } from "@sfly/schema";
import { createFileRoute } from "@tanstack/react-router";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { inItsProject } from "#/lib/moved-route";
import { SessionPage } from "#/sessions/SessionPage";

export const Route = createFileRoute("/p/$project/_shell/sessions/$id")({
	// 资源不在地址里的项目时，跳到它所在的项目（#499）。
	beforeLoad: inItsProject("/p/$project/sessions/$id", (id) =>
		apiQuery(sessionsApi.get, { params: { id }, query: {} }),
	),
	staticData: { crumb: [PAGE.assistant, PAGE.session] },
	component: SessionRoute,
});

/** 会话页（#542）：带外壳（侧边栏和顶栏）。 */
function SessionRoute() {
	const { id } = Route.useParams();
	return <SessionPage id={id} />;
}
