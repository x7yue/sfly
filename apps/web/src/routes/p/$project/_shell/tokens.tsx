import { tokensApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { ManageRequired, useManageAccess } from "#/projects/manage-required";
import { TokensPage } from "#/tokens/TokensPanel";
import { buttonVariants } from "@/components/ui/button";

export const Route = createFileRoute("/p/$project/_shell/tokens")({
	staticData: { crumb: PAGE.projectTokens },
	component: ProjectTokensRoute,
});

/**
 * 项目设置里的「项目令牌」页（ADR 0029「凭据」）：项目令牌属于项目（服务账号），给自动化和自建页面用；
 * 签发、列出、吊销都要这个项目的「管理」范围，项目令牌自己不带「管理」。页面按路径里的项目显示（项目切换在 #499）。
 * 知道当前用户没有「管理」时不读列表，写明要什么权限（#1075）。
 */
function ProjectTokensRoute() {
	const { project } = Route.useParams();
	const access = useManageAccess(project);
	const tokens = useQuery({
		...apiQuery(tokensApi.listProject, { params: { project } }),
		enabled: access === "allowed",
	});
	return (
		<TokensPage
			owner={{ kind: "project", project }}
			tokens={tokens}
			pending={access === "pending"}
			blocked={
				access === "denied" && <ManageRequired project={project} what={PAGE.projectTokens} />
			}
			blockedAction={
				access === "denied" && (
					<Link
						to="/p/$project/settings"
						params={{ project }}
						className={buttonVariants({ variant: "primary" })}
					>
						前往项目设置
					</Link>
				)
			}
			title={PAGE.projectTokens}
			description="属于项目服务账号"
			intro={
				<>
					项目令牌属于项目，不属于某个人，给自动化和自建页面用，范围由签发时选定，不能带「管理」。签发、查看和吊销都需要这个项目的「管理」范围。代表你自己的令牌（命令行和
					API 客户端用的）见
					<Link to="/account/tokens" className={INLINE_LINK}>
						个人令牌
					</Link>
					。
				</>
			}
		/>
	);
}
