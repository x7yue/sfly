import { type AdminActionView, projectsApi } from "@sfly/schema";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ShieldCheckIcon } from "lucide-react";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Panel } from "#/components/page";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { PROJECTS } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { Button } from "@/components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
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
			<div className="mb-2 flex min-h-7.5 items-center gap-2.5">
				<h2 id="admin-actions-heading" className="m-0 text-base font-semibold">
					{PROJECTS.adminActions}
				</h2>
			</div>
			<p className="m-0 mb-3 text-sm text-fg-2">{PROJECTS.adminActionsIntro}</p>
			<Panel>
				<QueryView
					query={actions}
					loading={<TableSkeleton columns={6} />}
					errorTitle="无法加载平台管理员的操作"
					isEmpty={(d) => d.pages.every((page) => page.actions.length === 0)}
					empty={
						<EmptyState
							icon={<ShieldCheckIcon />}
							title="平台管理员没有在这个项目里做过越权的写操作"
							description="他不是成员时的写、角色不够时靠平台管理员权限做的写，都会记在这里。"
						/>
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

function AdminActionTable({ project, actions }: { project: string; actions: AdminActionView[] }) {
	return (
		<Table aria-label={PROJECTS.adminActions}>
			<TableHeader>
				<TableRow>
					<TableHead width="fit">时间</TableHead>
					<TableHead width="fit">平台管理员</TableHead>
					<TableHead>接口和资源</TableHead>
					<TableHead width="fit">经</TableHead>
					<TableHead width="fit">他当时</TableHead>
					<TableHead width="fit">结果</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{actions.map((action) => (
					<TableRow key={action.id} data-admin-action={action.id}>
						<TableCell className="font-mono whitespace-nowrap text-fg-2">
							{formatDateTime(action.at)}
						</TableCell>
						<TableCell className="whitespace-nowrap">
							<span className="text-fg-1">
								<MemberText field="account.name" text={action.user.display_name} />
							</span>{" "}
							<span className="font-mono text-xs text-fg-3">{action.user.login_name}</span>
						</TableCell>
						<TableCell>
							<span className="flex min-w-0 flex-col gap-0.5">
								<span className="font-mono text-xs text-fg-1">{action.route}</span>
								<span className="text-xs text-fg-3">
									<ResourceText project={project} action={action} />
								</span>
							</span>
						</TableCell>
						<TableCell className="whitespace-nowrap text-fg-2">
							<UntrustedParts parts={viaParts(action.token_name)} />
						</TableCell>
						<TableCell className="whitespace-nowrap text-fg-2">
							{memberRoleText(action.member_role)}
						</TableCell>
						<TableCell
							className={
								actionOutcome(action.status) === "done"
									? "whitespace-nowrap text-fg-2"
									: "whitespace-nowrap text-warn-fg"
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

/** 作用在哪个资源上：场景、运行、会话链到它的页面（已经删掉的打开时照常说明），别的写类别和值。值按不可信的文字显示。 */
function ResourceText({ project, action }: { project: string; action: AdminActionView }) {
	const label = resourceKindLabel(action.resource_kind);
	const id = action.resource_id;
	if (id === null) return <>{label}</>;
	const link =
		action.resource_kind === "scenario"
			? ({ to: "/p/$project/orchestrations/$id", params: { project, id } } as const)
			: action.resource_kind === "run"
				? ({ to: "/p/$project/runs/$id", params: { project, id } } as const)
				: action.resource_kind === "session"
					? ({ to: "/p/$project/sessions/$id", params: { project, id } } as const)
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
