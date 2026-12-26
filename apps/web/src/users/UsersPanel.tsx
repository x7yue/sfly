import { type UserView, usersApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Panel } from "#/components/page";
import { StatusPill } from "#/components/status";
import { MemberText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { cn } from "#/lib/cn";
import { PAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { useIdentity } from "#/lib/identity";
import { INLINE_LINK } from "#/lib/inline-link";
import { memberPlain } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import {
	countPlatformUsers,
	PLATFORM_ROLE_PILL,
	platformRoleLabel,
	ROLE_PILL_BASE,
} from "#/projects/role-access";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { UsersIcon } from "@/components/ui/icon";
import { Notice } from "@/components/ui/small-parts";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { AccountCards } from "./AccountCards";
import { SetDisabledDialog } from "./dialogs";
import { CreateUserDialog, ResetPasswordDialog } from "./password-dialogs";

/**
 * 用户管理（#1090，只给平台管理员；接口 `GET /users` 等同样只认平台管理员的登录）：列、建、停用和恢复、重置密码。
 * 不做删除用户、改登录名、改是不是平台管理员。
 */
export function UsersPanel({ createRequested, onCreateClosed }: UsersPanelProps) {
	const users = useQuery(apiQuery(usersApi.list));
	const [created, setCreated] = useState<UserView | null>(null);
	return (
		<>
			<Notice className="mb-4" icon={<UsersIcon aria-hidden="true" />}>
				这里管理本地登录账号；建好用户后需去对应项目的「项目设置」里把人加进项目。
			</Notice>
			{created && <CreatedNotice user={created} onDismiss={() => setCreated(null)} />}
			<Panel>
				<QueryView
					query={users}
					loading={<TableSkeleton columns={5} />}
					errorTitle="无法加载用户"
					isEmpty={(d) => d.users.length === 0}
					empty={
						<EmptyState
							icon={<UsersIcon />}
							title="还没有用户"
							description="点右上角的「建用户」。"
						/>
					}
				>
					{(data) => <UserTable users={data.users} />}
				</QueryView>
			</Panel>
			{users.data && <AccountCards counts={countPlatformUsers(users.data.users)} />}
			<CreateUserDialog
				open={createRequested}
				onOpenChange={(open) => {
					if (!open) onCreateClosed();
				}}
				onCreated={setCreated}
			/>
		</>
	);
}

export interface UsersPanelProps {
	createRequested: boolean;
	onCreateClosed: () => void;
}

/** 建好之后：他还不属于任何项目，指向项目设置里加成员的地方。 */
function CreatedNotice({ user, onDismiss }: { user: UserView; onDismiss: () => void }) {
	const project = useProject();
	return (
		<output
			data-slot="user-created"
			className="mb-3 flex items-center gap-3 rounded-lg border border-ok bg-ok-bg px-3 py-2 text-body text-foreground"
		>
			<span className="flex-1">
				已建用户 <MemberText field="account.name" text={user.display_name} />（
				<span className="font-mono">
					<MemberText field="account.name" text={user.login_name} />
				</span>
				）。他还不属于任何项目：
				<Link to="/p/$project/settings" params={{ project }} className={INLINE_LINK}>
					去项目设置里把他加进项目
				</Link>
				。
			</span>
			<Button size="sm" variant="ghost" onClick={onDismiss}>
				知道了
			</Button>
		</output>
	);
}

function UserTable({ users }: { users: UserView[] }) {
	return (
		<Table aria-label={PAGE.users}>
			<TableHeader>
				<TableRow>
					<TableHead width="grow">用户</TableHead>
					<TableHead width="fit">角色</TableHead>
					<TableHead width="fit">状态</TableHead>
					<TableHead width="fit">建立时间</TableHead>
					<TableHead width="fit" className="text-right">
						操作
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{users.map((user) => (
					<UserRow key={user.id} user={user} />
				))}
			</TableBody>
		</Table>
	);
}

function InitialAvatar({ name, disabled }: { name: string; disabled: boolean }) {
	const initial = Array.from(name.trim())[0] ?? "?";
	return (
		<span
			title={memberPlain("account.name", name)}
			aria-hidden="true"
			className={cn(
				"inline-grid size-7 flex-none place-items-center rounded-full border-2 border-muted text-caption font-semibold select-none",
				disabled ? "bg-disabled-bg text-disabled-fg" : "bg-selection text-(--primary)",
			)}
		>
			{initial}
		</span>
	);
}

function UserRow({ user }: { user: UserView }) {
	const identity = useIdentity();
	const isMe = identity.status === "user" && identity.user.id === user.id;
	const [resetting, setResetting] = useState(false);
	const [toggling, setToggling] = useState(false);
	const disabled = user.disabled_at !== null;
	return (
		<TableRow data-user={user.login_name}>
			<TableCell width="grow">
				<span className="flex min-w-0 items-center gap-2">
					<InitialAvatar name={user.display_name} disabled={disabled} />
					<span className="flex min-w-0 flex-col">
						<span className="truncate text-body font-medium text-foreground">
							<MemberText field="account.name" text={user.display_name} />
						</span>
						<span className="flex items-center gap-2">
							<span className="truncate font-mono text-mono-sm text-muted-foreground">
								<MemberText field="account.name" text={user.login_name} />
							</span>
							{isMe && <Badge>你</Badge>}
						</span>
					</span>
				</span>
			</TableCell>
			<TableCell className="whitespace-nowrap">
				<span
					className={cn(
						ROLE_PILL_BASE,
						user.is_platform_admin ? PLATFORM_ROLE_PILL.admin : PLATFORM_ROLE_PILL.regular,
					)}
				>
					{platformRoleLabel(user.is_platform_admin)}
				</span>
			</TableCell>
			<TableCell className="whitespace-nowrap">
				{disabled ? (
					<span title={`停用于 ${formatDateTime(user.disabled_at ?? "")}`}>
						<span className="inline-flex h-6 items-center rounded-full bg-warn-bg px-2">
							<StatusPill kind="warn">已停用</StatusPill>
						</span>
					</span>
				) : (
					<span className="inline-flex h-6 items-center rounded-full bg-ok-bg px-2">
						<StatusPill kind="ok">正常</StatusPill>
					</span>
				)}
			</TableCell>
			<TableCell className="font-mono whitespace-nowrap text-mono text-ink-subtle tabular-nums">
				{formatDateTime(user.created_at)}
			</TableCell>
			<TableCell>
				<div className="flex justify-end gap-2">
					<Button size="sm" onClick={() => setResetting(true)}>
						重置密码
					</Button>
					<Button
						size="sm"
						variant={disabled ? "default" : "danger"}
						onClick={() => setToggling(true)}
					>
						{disabled ? "恢复" : "停用"}
					</Button>
				</div>
				<ResetPasswordDialog user={user} open={resetting} onOpenChange={setResetting} />
				<SetDisabledDialog
					user={user}
					disable={!disabled}
					open={toggling}
					onOpenChange={setToggling}
				/>
			</TableCell>
		</TableRow>
	);
}
