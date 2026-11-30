import { authApi, type CurrentUser } from "@sfly/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { KeyRoundIcon, LockKeyholeIcon, LogOutIcon, ServerIcon, TicketIcon } from "lucide-react";
import { useState } from "react";
import { notify } from "#/components/feedback/notify";
import { callApi } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { setCurrentUser } from "#/lib/identity";
import { hasScope, useProject, useProjectScopes } from "#/lib/project";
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
import { ChangePasswordDialog } from "./ChangePasswordDialog";

/**
 * 顶栏右上角的账号菜单：显示名、登录名，令牌页、修改密码、登出。
 * 登出之后回到登录页：没有登录什么页面都用不了（#494 起不带凭据的请求一律 401）。
 */
export function AccountMenu({ user }: { user: CurrentUser }) {
	const project = useProject();
	const scopes = useProjectScopes();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [passwordOpen, setPasswordOpen] = useState(false);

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
					className="flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-sm text-fg-2 hover:bg-raised hover:text-fg-1 aria-expanded:bg-raised aria-expanded:text-fg-1"
				>
					<span
						aria-hidden
						className="grid size-6.5 flex-none place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground"
					>
						{[...user.display_name][0]?.toUpperCase()}
					</span>
					{user.display_name}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-56">
					<DropdownMenuGroup>
						<DropdownMenuLabel className="flex flex-col gap-0.5">
							<span className="flex items-center gap-1.5 text-fg-1">
								{user.display_name}
								{user.is_platform_admin && <Badge>平台管理员</Badge>}
							</span>
							<span className="font-mono text-xs font-normal text-fg-3">{user.login_name}</span>
						</DropdownMenuLabel>
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => void navigate({ to: "/account/tokens" })}>
						<TicketIcon />
						{PAGE.tokens}
					</DropdownMenuItem>
					{hasScope(scopes, "manage") && (
						// 项目密钥的列表和写都要「管理」（#503）：没有的人不显示这一项（服务端照样检查）。
						<DropdownMenuItem
							onClick={() => void navigate({ to: "/p/$project/secrets", params: { project } })}
						>
							<LockKeyholeIcon />
							{PAGE.projectSecrets}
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
