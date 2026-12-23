import { orchestrationsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PageLoading } from "#/components/feedback/states";
import { apiQuery } from "#/lib/api";
import { MESSAGE, PAGE, TERM } from "#/lib/copy";
import { InProject } from "#/lib/in-project";
import { inItsProject } from "#/lib/moved-route";
import { VersionHistory } from "#/versions/VersionHistory";

/** 版本历史（04-G）：时间线选中版本、字段级并排 diff；回滚 = 用旧版本的内容新建版本；只读画布对照节点级差异。 */
export const Route = createFileRoute("/p/$project/_shell/orchestrations/$id_/versions")({
	// 资源不在地址里的项目时，跳到它所在的项目（#499）。
	beforeLoad: inItsProject("/p/$project/orchestrations/$id/versions", (id) =>
		apiQuery(orchestrationsApi.get, { params: { id } }),
	),
	staticData: { crumb: [PAGE.scenarios, PAGE.versions] },
	validateSearch: (search: Record<string, unknown>): { a?: number; b?: number } => {
		const num = (v: unknown) => {
			const n = Number(v);
			return Number.isInteger(n) && n > 0 ? n : undefined;
		};
		return { a: num(search.a), b: num(search.b) };
	},
	component: VersionsPage,
});

function VersionsPage() {
	const { id } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const scenario = useQuery(apiQuery(orchestrationsApi.get, { params: { id } }));
	return (
		<InProject
			query={scenario}
			to="/p/$project/orchestrations/$id/versions"
			errorTitle={MESSAGE.loadFailed(TERM.scenario)}
			pending={<PageLoading />}
		>
			{() => (
				<VersionHistory
					orchestrationId={id}
					a={search.a}
					b={search.b}
					onPick={(next) => navigate({ search: (prev) => ({ ...prev, ...next }), replace: true })}
				/>
			)}
		</InProject>
	);
}
