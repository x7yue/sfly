import { authApi, type CurrentUser } from "@sfly/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { notify } from "#/components/feedback/notify";
import { callApi } from "#/lib/api";
import { cn } from "#/lib/cn";
import { PAGE, PROJECTS } from "#/lib/copy";
import { setCurrentUser } from "#/lib/identity";
import { useProject, useProjects } from "#/lib/project";
import { Badge } from "@/components/ui/badge";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { KeyRoundIcon, LogOutIcon, ServerIcon, TicketIcon, UsersIcon } from "@/components/ui/icon";
import { ChangePasswordDialog } from "./ChangePasswordDialog";

/**
 * 侧栏底部的账号菜单（Iris：头像 28 + 显示名 13/18 500 + 角色 12/16 三级文字）：令牌页、修改密码、登出。
 * 折叠成一列图标时只留头像。按钮的无障碍名称是显示名（读屏和用例按显示名找它）。
 * 登出之后回到登录页：没有登录什么页面都用不了（#494 起不带凭据的请求一律 401）。
 */
export function AccountMenu({
	user,
	collapsed = false,
}: {
	user: CurrentUser;
	collapsed?: boolean;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const project = useProject();
	const projects = useProjects();
	const [passwordOpen, setPasswordOpen] = useState(false);
	const current = projects.data?.projects.find((p) => p.id === project);
	const role = user.is_platform_admin
		? PROJECTS.platformAdmin
		: current && current.role !== null
			? PROJECTS.role[current.role]
			: null;

	const logout = async () => {
		try {
			await callApi(authApi.logout);
		} catch (error) {
			// 登出没有成功（连不上控制面、控制面出错）：照实说，人还是登录着，不装作已经登出。
			// 别处已经注销了登录、公开地址对不上这些情况控制面都回 204 并清掉 Cookie，不会走到这里。
			notify.error(`登出失败：${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		setCurrentUser(null);
		queryClient.clear();
		notify.info("已登出");
		await navigate({ to: "/login" });
	};

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					title="账号"
					aria-label={user.display_name}
					className={cn(
						"flex cursor-pointer items-center gap-2.5 rounded-sm text-left hover:bg-primary aria-expanded:bg-primary",
						collapsed ? "size-9 justify-center px-0" : "w-full px-2 py-1",
					)}
				>
					<span
						aria-hidden
						className="grid size-7 flex-none place-items-center rounded-full bg-selection text-caption font-semibold text-primary"
					>
						{[...user.display_name][0]?.toUpperCase()}
					</span>
					{!collapsed && (
						<span className="min-w-0 flex-1">
							<span className="block truncate text-meta font-medium text-foreground">
								{user.display_name}
							</span>
							{role && (
								<span className="block truncate text-caption text-muted-foreground">{role}</span>
							)}
						</span>
					)}
				</DropdownMenuTrigger>
				<DropdownMenuContent side="top" align="start" className="w-56">
					<DropdownMenuGroup>
						<DropdownMenuLabel className="flex flex-col gap-0.5">
							<span className="flex items-center gap-1.5 text-foreground">
								{user.display_name}
								{user.is_platform_admin && <Badge>平台管理员</Badge>}
							</span>
							<span className="font-mono text-mono font-normal text-muted-foreground">
								{user.login_name}
							</span>
						</DropdownMenuLabel>
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => void navigate({ to: "/account/tokens" })}>
						<TicketIcon />
						{PAGE.tokens}
					</DropdownMenuItem>
					{user.is_platform_admin && (
						// 用户管理（#1090）：和「系统信息」一样只给平台管理员，接口同样只认平台管理员。
						<DropdownMenuItem onClick={() => void navigate({ to: "/admin/users" })}>
							<UsersIcon />
							{PAGE.users}
						</DropdownMenuItem>
					)}
					{user.is_platform_admin && (
						// 整个部署的状态（#503 历史运行迁移的进度）：只有平台管理员能看，接口同样只认平台管理员。
						<DropdownMenuItem onClick={() => void navigate({ to: "/system" })}>
							<ServerIcon />
							{PAGE.system}
						</DropdownMenuItem>
					)}
					<DropdownMenuItem onClick={() => setPasswordOpen(true)}>
						<KeyRoundIcon />
						修改密码…
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => void logout()}>
						<LogOutIcon />
						登出
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<ChangePasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} />
		</>
	);
}
