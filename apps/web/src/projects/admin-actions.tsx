import { type AdminActionView, projectsApi } from "@sfly/schema";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Panel } from "#/components/page";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { PROJECTS } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { Button } from "@/components/ui/button";
import { InfoIcon, ShieldCheckIcon } from "@/components/ui/icon";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DoneText } from "./admin-action-done";
import {
	actionOutcome,
	memberRoleText,
	outcomeText,
	resourceKindLabel,
	resourceNameField,
	viaParts,
} from "./admin-action-text";

/**
 * 项目设置页的「平台管理员的操作」（#499，ADR 0029）：平台管理员在每个项目里都有项目管理员的权限，拦不住，所以对项目透明。
 * 列出他不是成员时的写、和他是成员但角色不够时靠平台管理员权限通过的写，从新到旧，一页 50 条，往下接着读更早的。
 * 项目里的人都能看。
 */
export function AdminActionsPanel({ project }: { project: string }) {
	const actions = useInfiniteQuery({
		queryKey: [...projectsApi.adminActions.key, { params: { project } }, "pages"] as const,
		queryFn: ({ pageParam }) =>
			callApi(projectsApi.adminActions, {
				params: { project },
				query: pageParam === null ? {} : { before: pageParam },
			}),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.before,
	});
	return (
		<section aria-labelledby="admin-actions-heading">
			<div className="mb-2 flex min-h-8 items-center gap-2">
				<h2 id="admin-actions-heading" className="m-0 text-lead">
					{PROJECTS.adminActions}
				</h2>
			</div>
			<p className="m-0 mb-3 text-body text-ink-subtle">{PROJECTS.adminActionsIntro}</p>
			<Panel>
				<QueryView
					query={actions}
					loading={<TableSkeleton columns={6} />}
					errorTitle="无法加载平台管理员的操作"
					isEmpty={(d) => d.pages.every((page) => page.actions.length === 0)}
					empty={
						// 说明只在小标题下面那一段（#1089），这里只说还没有。
						<EmptyState icon={<ShieldCheckIcon />} title="还没有平台管理员的操作" />
					}
				>
					{(data) => (
						<AdminActionTable
							project={project}
							actions={data.pages.flatMap((page) => page.actions)}
						/>
					)}
				</QueryView>
			</Panel>
			{actions.hasNextPage && (
				<div className="mt-3 flex justify-center">
					<Button
						disabled={actions.isFetchingNextPage}
						onClick={() => void actions.fetchNextPage()}
					>
						{actions.isFetchingNextPage ? "正在读取…" : "读更早的"}
					</Button>
				</div>
			)}
		</section>
	);
}

export function AdminActionTable({
	project,
	actions,
}: {
	project: string;
	actions: AdminActionView[];
}) {
	return (
		<Table aria-label={PROJECTS.adminActions}>
			<TableHeader>
				<TableRow>
					<TableHead width="fit">时间</TableHead>
					<TableHead width="fit">平台管理员</TableHead>
					<TableHead width="grow">做了什么</TableHead>
					<TableHead width="fit">经</TableHead>
					<TableHead width="fit">他当时</TableHead>
					<TableHead width="fit">结果</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{actions.map((action) => (
					<TableRow key={action.id} data-admin-action={action.id}>
						<TableCell className="font-mono whitespace-nowrap text-ink-subtle tabular-nums">
							{formatDateTime(action.at)}
						</TableCell>
						<TableCell className="whitespace-nowrap">
							<span className="text-foreground">
								<MemberText field="account.name" text={action.user.display_name} />
							</span>{" "}
							<span className="font-mono text-mono text-muted-foreground">
								{action.user.login_name}
							</span>
						</TableCell>
						<TableCell width="grow">
							<DoneCell project={project} action={action} />
						</TableCell>
						<TableCell className="whitespace-nowrap text-ink-subtle">
							<UntrustedParts parts={viaParts(action.token_name)} />
						</TableCell>
						<TableCell className="whitespace-nowrap text-ink-subtle">
							{memberRoleText(action.member_role)}
						</TableCell>
						<TableCell
							className={
								actionOutcome(action.status) === "done"
									? "whitespace-nowrap text-ink-subtle"
									: "whitespace-nowrap text-warn"
							}
						>
							{outcomeText(action.status)}
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

/** 调用的接口（方法和路径模板）和作用在哪个资源上。 */
function RouteText({ project, action }: { project: string; action: AdminActionView }) {
	return (
		<span className="flex min-w-0 flex-col gap-1">
			<span className="font-mono text-mono text-foreground">{action.route}</span>
			<span className="text-meta text-muted-foreground">
				<ResourceText project={project} action={action} />
			</span>
		</span>
	);
}

/**
 * 「做了什么」一列（#1089）：写下时算好的种类和对象写成一句话，接口和资源收进后面那个小按钮的提示里（悬停或键盘聚焦都出来，
 * 只有 `title` 的话键盘和触屏拿不到；不把整句做成提示的触发点，句子里的场景是链接，不套在另一个能聚焦的东西里）。
 * 没有这一份的（之前的记录、没写明的写、没做成的）照旧写接口和资源。
 */
function DoneCell({ project, action }: { project: string; action: AdminActionView }) {
	if (action.done === null) return <RouteText project={project} action={action} />;
	return (
		<span className="inline-flex items-center gap-2 text-foreground">
			<span>
				<DoneText project={project} done={action.done} />
			</span>
			<Tooltip>
				<TooltipTrigger
					render={
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="接口和资源"
							className="text-muted-foreground"
						/>
					}
				>
					<InfoIcon />
				</TooltipTrigger>
				<TooltipContent className="max-w-md wrap-anywhere">
					<RouteText project={project} action={action} />
				</TooltipContent>
			</Tooltip>
		</span>
	);
}

/** 作用在哪个资源上：场景、运行链到它的页面，别的写类别和值。值按不可信的文字显示。 */
function ResourceText({ project, action }: { project: string; action: AdminActionView }) {
	const label = resourceKindLabel(action.resource_kind);
	const id = action.resource_id;
	if (id === null) return <>{label}</>;
	const link =
		action.resource_kind === "scenario"
			? ({ to: "/p/$project/orchestrations/$id", params: { project, id } } as const)
			: action.resource_kind === "run"
				? ({ to: "/p/$project/runs/$id", params: { project, id } } as const)
				: undefined;
	// 定位值显示时在自己的边界上处理（删除飞书机器人时它就是机器人名）；链接用原值。
	const field = resourceNameField(action.resource_kind);
	const shown = field ? (
		<MemberText field={field} text={id} />
	) : (
		<UntrustedText text={id} mode="line" />
	);
	return (
		<>
			{label}{" "}
			{link ? (
				<Link {...link} className="font-mono underline decoration-border underline-offset-2">
					{shown}
				</Link>
			) : (
				<span className="font-mono">{shown}</span>
			)}
		</>
	);
}
