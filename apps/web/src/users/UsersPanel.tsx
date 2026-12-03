import { type UserView, usersApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Panel } from "#/components/page";
import { MemberText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { useIdentity } from "#/lib/identity";
import { INLINE_LINK } from "#/lib/inline-link";
import { useProject } from "#/lib/project";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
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
			className="mb-3 flex items-center gap-3 rounded-lg border border-ok-line bg-ok-soft px-3 py-2 text-sm text-fg-1"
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
					<TableHead>用户</TableHead>
					<TableHead width="fit">角色</TableHead>
					<TableHead width="fit">状态</TableHead>
					<TableHead width="fit">建立时间</TableHead>
					<TableHead width="fit">
						<span className="sr-only">操作</span>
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

function UserRow({ user }: { user: UserView }) {
	const identity = useIdentity();
	const isMe = identity.status === "user" && identity.user.id === user.id;
	const [resetting, setResetting] = useState(false);
	const [toggling, setToggling] = useState(false);
	const disabled = user.disabled_at !== null;
	return (
		<TableRow data-user={user.login_name}>
			<TableCell>
				<span className="flex min-w-0 items-center gap-2">
					<span className="truncate text-fg-1">
						<MemberText field="account.name" text={user.display_name} />
					</span>
					<span className="font-mono text-xs text-fg-3">
						<MemberText field="account.name" text={user.login_name} />
					</span>
					{isMe && <Badge>你</Badge>}
				</span>
			</TableCell>
			<TableCell className="whitespace-nowrap text-fg-2">
				{user.is_platform_admin ? <Badge>平台管理员</Badge> : "普通用户"}
			</TableCell>
			<TableCell className="whitespace-nowrap text-fg-2">
				{disabled ? (
					<span title={`停用于 ${formatDateTime(user.disabled_at ?? "")}`}>
						<Badge variant="warn">已停用</Badge>
					</span>
				) : (
					"正常"
				)}
			</TableCell>
			<TableCell className="font-mono whitespace-nowrap text-fg-2">
				{formatDateTime(user.created_at)}
			</TableCell>
			<TableCell>
				<div className="flex justify-end gap-1">
					<Button size="sm" variant="ghost" onClick={() => setResetting(true)}>
						重置密码
					</Button>
					<Button size="sm" variant="ghost" onClick={() => setToggling(true)}>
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
