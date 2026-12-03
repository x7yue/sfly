import { pendingOperationsApi, sessionsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ErrorMessage } from "#/components/feedback/error-message";
import { QueryView, TableSkeleton } from "#/components/feedback/states";
import { useListNavigation } from "#/components/list-navigation";
import { Page, PageHeader, Panel, SectionHeading } from "#/components/page";
import { apiQuery } from "#/lib/api";
import { PAGE, SESSION } from "#/lib/copy";
import { BACKGROUND_POLL_MS, STATUS_POLL_MS } from "#/lib/polling";
import { useProject } from "#/lib/project";
import { NewSession } from "#/sessions/NewSession";
import { pendingBySession } from "#/sessions/pending-operations";
import { SessionList } from "#/sessions/SessionList";

export const Route = createFileRoute("/p/$project/_shell/")({
	staticData: { crumb: PAGE.assistant },
	component: AssistantPage,
});

/**
 * 助手页，项目首页（#542、#553）：一个输入框（说一句话就开始一个会话，助手此刻能不能用写在输入框旁边，`NewSession`），和本项目的会话。
 * 列表在窗口重新获得焦点时和建会话之后刷新，不开事件流；有会话在做或排队时每 5 秒重新查询，排队的位置前进了、做完的会话回到空闲
 * 才看得到（#544）；别的时候每 10 秒（就绪状态里的探测结果，#498）。项目里待批准的操作另读一份（`pendingOperationsApi.listProject`），
 * 有的会话在状态下面写「N 条待批准」（#1085）。
 */
function AssistantPage() {
	const project = useProject();
	const sessions = useQuery({
		...apiQuery(sessionsApi.list, { params: { project } }),
		refetchOnWindowFocus: true,
		// 有会话在做或排队时每 5 秒重新查询；标签页在后台时不查（`refetchIntervalInBackground` 默认就是 false，写明白）；
		// 没有在做或排队的会话时每 10 秒：就绪状态里工作台探测项目外 Agent 的结果（#498）一直开着的页面也要看得到。
		refetchInterval: (query) =>
			query.state.data?.sessions.some((s) => s.status === "running" || s.status === "queued")
				? STATUS_POLL_MS
				: BACKGROUND_POLL_MS,
		refetchIntervalInBackground: false,
	});
	// 各个会话待批准的操作（#1085）：会话列表的状态一列写「N 条待批准」。和列表一样窗口重新获得焦点时、每 10 秒重新读。
	// 读不到时不挡列表，但在列表上面写明读不到（不当成都没有，#1099 第 1 轮）；缓存里上次读到的也不用。
	const pending = useQuery({
		...apiQuery(pendingOperationsApi.listProject, {
			params: { project },
			query: { status: "pending" },
		}),
		refetchOnWindowFocus: true,
		refetchInterval: BACKGROUND_POLL_MS,
		refetchIntervalInBackground: false,
	});
	useListNavigation();
	return (
		<Page>
			<PageHeader title={PAGE.assistant} />
			<QueryView
				query={sessions}
				loading={
					<Panel>
						<TableSkeleton columns={4} />
					</Panel>
				}
				errorTitle="无法加载助手"
			>
				{(data) => (
					<div className="flex flex-col gap-4">
						<NewSession readiness={data.readiness} />
						<section aria-labelledby="session-list-heading">
							<SectionHeading level={2} id="session-list-heading">
								{SESSION.list.heading}
							</SectionHeading>
							{pending.status === "error" && (
								<output
									data-testid="list-pending-error"
									className="mb-2 block text-sm text-warn-fg"
								>
									{SESSION.operations.pendingListFailed}
									<ErrorMessage error={pending.error} />
								</output>
							)}
							<SessionList
								sessions={data.sessions}
								truncated={data.truncated}
								pending={
									pending.status === "success"
										? pendingBySession(pending.data.operations)
										: undefined
								}
							/>
						</section>
					</div>
				)}
			</QueryView>
		</Page>
	);
}
