import { Link } from "@tanstack/react-router";
import { LockKeyholeIcon } from "lucide-react";
import { EmptyState } from "#/components/feedback/states";
import { PROJECTS } from "#/lib/copy";
import { type ProjectScopes, useProjectScopes } from "#/lib/project";
import { buttonVariants } from "@/components/ui/button";

/**
 * 只有「管理」范围才能看的项目页（项目令牌、项目密钥，#1075）读不读列表：
 * - `allowed`：有「管理」，照常读；
 * - `denied`：知道他没有「管理」，不发列表请求（必然 403），页面写明要什么权限；
 * - `pending`：项目清单还没读到，先等；
 * - 读项目清单失败、项目不在清单里：照常读，由服务端回答（页面照旧显示它的原因）。
 */
export type ManageAccess = "allowed" | "denied" | "pending";

function manageAccess(scopes: ProjectScopes): ManageAccess {
	if (scopes.known) return scopes.scopes.includes("manage") ? "allowed" : "denied";
	return scopes.why === "loading" ? "pending" : "allowed";
}

export const useManageAccess = (project: string): ManageAccess =>
	manageAccess(useProjectScopes(project));

/** 没有「管理」范围时代替列表：中性的说明和去项目设置（看成员和项目管理员）的链接，不是错误、没有「重试」。 */
export function ManageRequired({ project, what }: { project: string; what: string }) {
	return (
		<EmptyState
			icon={<LockKeyholeIcon />}
			title={PROJECTS.manageRequiredTitle(what)}
			description={PROJECTS.manageRequiredDescription}
		>
			<Link to="/p/$project/settings" params={{ project }} className={buttonVariants()}>
				{PROJECTS.settings}
			</Link>
		</EmptyState>
	);
}
