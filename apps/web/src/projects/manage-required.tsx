import type { ProjectRoleName } from "@sfly/schema";
import { projectsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	ChevronRightIcon,
	LayoutGridIcon,
	ListTreeIcon,
	LockKeyholeIcon,
	SlidersHorizontalIcon,
} from "lucide-react";
import { apiQuery } from "#/lib/api";
import { PROJECTS } from "#/lib/copy";
import { useProjectScopes } from "#/lib/project";

/**
 * 只有「管理」范围才能看的项目页（项目令牌、项目密钥，#1075）读不读列表：
 * - `allowed`：有「管理」，照常读；
 * - `denied`：知道他没有「管理」，不发列表请求（必然 403），页面写明要什么权限；
 * - `pending`：项目清单还没读到，先等；
 * - 读项目清单失败、项目不在清单里：照常读，由服务端回答（页面照旧显示它的原因）。
 */
export type ManageAccess = "allowed" | "denied" | "pending";

function manageAccess(scopes: ReturnType<typeof useProjectScopes>): ManageAccess {
	if (scopes.known) return scopes.scopes.includes("manage") ? "allowed" : "denied";
	return scopes.why === "loading" ? "pending" : "allowed";
}

export const useManageAccess = (project: string): ManageAccess =>
	manageAccess(useProjectScopes(project));

function useProjectRole(project: string): ProjectRoleName | null {
	const query = useQuery(apiQuery(projectsApi.list));
	return query.data?.projects.find((item) => item.id === project)?.role ?? null;
}

/** 没有「管理」范围时的说明卡（04-K）：说明需要什么权限，给三条真的能去的入口——不编造「申请访问权限」。 */
export function ManageRequiredCard({
	project,
	what,
	role,
}: {
	project: string;
	what: string;
	/** 当前用户在这个项目里的角色；不知道时不写「你当前角色是…」。 */
	role?: ProjectRoleName | null;
}) {
	const entries = [
		{
			key: "dashboard",
			to: "/p/$project" as const,
			label: "工作台",
			detail: "查看现在在跑什么、哪里失败",
			icon: LayoutGridIcon,
		},
		{
			key: "orchestrations",
			to: "/p/$project/orchestrations" as const,
			label: "场景编排",
			detail: "打开编排画布，发起一次运行或查看版本历史",
			icon: ListTreeIcon,
		},
		{
			key: "settings",
			to: "/p/$project/settings" as const,
			label: PROJECTS.settings,
			detail: "查看成员和各自的角色，找到项目管理员",
			icon: SlidersHorizontalIcon,
		},
	];
	const roleText = role && role !== "project_admin" ? PROJECTS.role[role] : undefined;
	const action = what === "项目密钥" ? "设置" : "签发";
	return (
		<section
			data-testid="manage-required"
			aria-label={PROJECTS.manageRequiredTitle(what)}
			className="mx-auto w-full max-w-[680px] rounded-lg border border-border bg-card px-6 py-8 text-center"
		>
			<span
				aria-hidden
				className="mx-auto mb-4 grid size-13 place-items-center rounded-lg border border-border bg-muted text-muted-foreground [&_svg]:size-5"
			>
				<LockKeyholeIcon />
			</span>
			<h3 className="m-0 mb-2 text-lead text-foreground">{what}仅项目管理员可见</h3>
			<p className="mx-auto mt-0 mb-5 max-w-[540px] text-body text-ink-subtle text-balance">
				{roleText
					? `你当前角色是「${roleText}」，查看和${action}${what}需要「管理」范围。`
					: `查看和${action}${what}需要这个项目的「管理」范围。`}
				{PROJECTS.manageRequiredDescription}
			</p>
			<p className="m-0 mb-2 text-caption text-muted-foreground">你可以前往</p>
			<ul className="m-0 flex list-none flex-col gap-2 p-0 text-left">
				{entries.map((entry) => {
					const Icon = entry.icon;
					return (
						<li key={entry.key}>
							<Link
								to={entry.to}
								params={{ project }}
								className="flex h-14 items-center gap-3 rounded-lg border border-border bg-secondary px-3 transition-colors hover:bg-muted"
							>
								<span className="grid size-8 flex-none place-items-center rounded-md border border-border bg-muted text-(--primary) [&_svg]:size-4">
									<Icon />
								</span>
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="text-body font-medium text-foreground">{entry.label}</span>
									<span className="text-caption text-muted-foreground">{entry.detail}</span>
								</span>
								<ChevronRightIcon
									aria-hidden
									className="size-3.5 flex-none text-(--primary)"
								/>
							</Link>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

/** 页面里用：从项目清单里读当前角色，交给 {@link ManageRequiredCard}。 */
export function ManageRequired({ project, what }: { project: string; what: string }) {
	return <ManageRequiredCard project={project} what={what} role={useProjectRole(project)} />;
}
