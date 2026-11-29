import { orchestrationsApi } from "@sfly/schema";
import { createFileRoute } from "@tanstack/react-router";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { inItsProject } from "#/lib/moved-route";
import { VersionHistory } from "#/versions/VersionHistory";

/** 版本历史：只读查看任意两个版本并对比差异，把旧版本恢复为新版本。 */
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
	return (
		<VersionHistory
			orchestrationId={id}
			a={search.a}
			b={search.b}
			onPick={(next) => navigate({ search: (prev) => ({ ...prev, ...next }), replace: true })}
		/>
	);
}
