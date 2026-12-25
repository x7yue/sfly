import { type OrchestrationView, orchestrationsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { ErrorState } from "#/components/feedback/states";
import { SCENARIO_TABS } from "#/editor/inspector/Inspector";
import { ScenarioEditor } from "#/editor/ScenarioEditor";
import { apiQuery } from "#/lib/api";
import { MESSAGE, TERM } from "#/lib/copy";
import { InProject } from "#/lib/in-project";
import { inItsProject } from "#/lib/moved-route";

/**
 * 编排画布：在壳层（248 侧栏 + 60 顶栏）下面的画布凹槽里（#1402），凹槽铺满 `@xyflow/react` 画布；
 * 画布自己的顶部控件 portal 进壳层顶栏的插槽。
 * `?run=<运行 ID>` 打开时进入「运行状态」模式并叠加该运行（监控页「在画布中打开」）；
 * `?node=<节点 ID>` 打开时选中该节点（运行抽屉里预检问题的「前往」）；
 * `?settings=focus` 打开时没选中节点，场景设置停在「关注项」页（运行监控概览的「设置关注项」）。
 */
export const Route = createFileRoute("/p/$project/_shell/orchestrations/$id")({
	// 资源不在地址里的项目时，跳到它所在的项目（#499）。
	beforeLoad: inItsProject("/p/$project/orchestrations/$id", (id) =>
		apiQuery(orchestrationsApi.get, { params: { id } }),
	),
	validateSearch: z.object({
		run: z.string().optional(),
		node: z.string().optional(),
		settings: z.enum(SCENARIO_TABS).optional().catch(undefined),
	}),
	component: EditorPage,
});

function EditorPage() {
	const { id } = Route.useParams();
	const orchestration = useQuery(apiQuery(orchestrationsApi.get, { params: { id } }));
	return (
		<InProject
			query={orchestration}
			to="/p/$project/orchestrations/$id"
			errorTitle={MESSAGE.loadFailed(TERM.scenario)}
			pending={<Loading />}
			frame={(node) => (
				<div className="absolute inset-0 overflow-auto bg-background p-6">{node}</div>
			)}
		>
			{(scenario) => <Editor scenario={scenario} />}
		</InProject>
	);
}

function Loading() {
	return (
		<output
			aria-label={MESSAGE.loading}
			className="absolute inset-0 grid place-items-center bg-surface-inset text-body text-muted-foreground"
		>
			加载场景…
		</output>
	);
}

/** 场景已经核对过属于地址里的项目（`InProject`）：再读编辑起点。 */
function Editor({ scenario }: { scenario: OrchestrationView }) {
	const { id } = Route.useParams();
	const { run, node, settings } = Route.useSearch();
	// 编辑起点只在进入页面时读取一次，避免后台刷新覆盖正在编辑的内容。
	const head = useQuery({
		...apiQuery(orchestrationsApi.head, { params: { id } }),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
	if (head.error && !head.data) {
		return (
			<div className="absolute inset-0 overflow-auto bg-background p-6">
				<ErrorState
					title={MESSAGE.loadFailed(TERM.scenario)}
					error={head.error}
					onRetry={() => void head.refetch()}
				/>
			</div>
		);
	}
	if (!head.data) return <Loading />;
	return (
		<ScenarioEditor
			key={`${id}:${run ?? ""}`}
			orchestration={scenario}
			head={head.data}
			initialRun={run}
			initialNode={node}
			initialSettings={settings}
		/>
	);
}
