import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { EmptyState } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { PAGE } from "#/lib/copy";
import { useIdentity } from "#/lib/identity";
import { UsersPanel } from "#/users/UsersPanel";
import { Button } from "@/components/ui/button";
import { LockKeyholeIcon, PlusIcon } from "@/components/ui/icon";

export const Route = createFileRoute("/_shell/admin/users")({
	staticData: { crumb: PAGE.users },
	component: UsersPage,
});

/**
 * 账号菜单里的「用户」页（#1090，只给平台管理员）：不是平台管理员（或还不知道是谁）时不渲染用户列表、不请求接口，直接打开地址只看到
 * 「没有权限」。服务端照旧只认平台管理员的登录，页面不是权限的边界。用户是平台级的，不在项目下，路径是 `/admin/users`。
 */
function UsersPage() {
	const identity = useIdentity();
	const admin = identity.status === "user" && identity.user.is_platform_admin;
	const [creating, setCreating] = useState(false);
	return (
		<Page>
			<PageHeader
				title={PAGE.users}
				description="平台级本地账号 · 仅平台管理员可见"
				actions={
					admin ? (
						<Button variant="primary" onClick={() => setCreating(true)}>
							<PlusIcon aria-hidden="true" />
							建用户
						</Button>
					) : undefined
				}
			/>
			{admin ? (
				<UsersPanel createRequested={creating} onCreateClosed={() => setCreating(false)} />
			) : identity.status === "unknown" ? null : (
				<Panel>
					<EmptyState
						icon={<LockKeyholeIcon />}
						title="没有权限"
						description="用户管理只有平台管理员能用。需要的话请平台管理员帮忙。"
					/>
				</Panel>
			)}
		</Page>
	);
}
