import {
	domainKey,
	LoginName,
	PROJECT_ROLES,
	type ProjectMember,
	type ProjectRoleName,
	projectsApi,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Panel } from "#/components/page";
import { MemberText } from "#/components/untrusted-text";
import { apiQuery, callApi } from "#/lib/api";
import { cn } from "#/lib/cn";
import { PROJECTS } from "#/lib/copy";
import { errorText, formatDateTime } from "#/lib/format";
import { useIdentity } from "#/lib/identity";
import { memberPlain } from "#/lib/member-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert, FormField } from "@/components/ui/form-field";
import { ChevronDownIcon, UsersIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { ProjectRoleCards } from "./RoleCards";
import {
	countProjectRoles,
	PROJECT_ROLE_CHEVRON,
	PROJECT_ROLE_PILL,
	ROLE_PILL_BASE,
} from "./role-access";

/**
 * 项目设置页的成员（#499）：项目里的人都能看同事和角色（「读」）；有「管理」范围的人加人、改角色、移除。最后一位项目管理员不能
 * 移除或降级，控制面拒绝（409）时照原话说明。这里只决定显示哪些操作，每个请求服务端照样检查。
 */

/** 改了成员之后：成员列表、我能进的项目（我的角色可能变了）、平台管理员的操作记录（平台管理员改的会多一条）都重新获取。 */
function useInvalidateProject() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(projectsApi.listMembers) });
}

const ROLE_OPTIONS = PROJECT_ROLES.map((role) => ({ value: role, label: PROJECTS.role[role] }));

export function MembersPanel({
	project,
	manage,
	adding,
	onAddingChange,
}: {
	project: string;
	manage: boolean;
	adding: boolean;
	onAddingChange: (open: boolean) => void;
}) {
	const members = useQuery(apiQuery(projectsApi.listMembers, { params: { project } }));
	return (
		<section aria-label={PROJECTS.members} className="mb-6">
			<Panel>
				<QueryView
					query={members}
					loading={<TableSkeleton columns={4} />}
					errorTitle="无法加载成员"
					isEmpty={(d) => d.members.length === 0}
					empty={
						<EmptyState
							icon={<UsersIcon />}
							title="项目里还没有成员"
							description="平台管理员可以把人加进来，并指定一位项目管理员。"
						/>
					}
				>
					{(data) => <MemberTable project={project} members={data.members} manage={manage} />}
				</QueryView>
			</Panel>
			{members.data && <ProjectRoleCards counts={countProjectRoles(members.data.members)} />}
			<AddMemberDialog project={project} open={adding} onOpenChange={onAddingChange} />
		</section>
	);
}

function MemberTable({
	project,
	members,
	manage,
}: {
	project: string;
	members: ProjectMember[];
	manage: boolean;
}) {
	return (
		<Table aria-label={PROJECTS.members}>
			<TableHeader>
				<TableRow>
					<TableHead>成员</TableHead>
					<TableHead width="fit">角色</TableHead>
					<TableHead width="fit">加入时间</TableHead>
					{manage && (
						<TableHead width="fit" className="text-right">
							操作
						</TableHead>
					)}
				</TableRow>
			</TableHeader>
			<TableBody>
				{members.map((member) => (
					<MemberRow key={member.user_id} project={project} member={member} manage={manage} />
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
				"inline-grid size-6.5 flex-none place-items-center rounded-full border-2 border-muted text-caption font-semibold select-none",
				disabled ? "bg-disabled-bg text-disabled-fg" : "bg-selection text-(--primary)",
			)}
		>
			{initial}
		</span>
	);
}

function MemberRow({
	project,
	member,
	manage,
}: {
	project: string;
	member: ProjectMember;
	manage: boolean;
}) {
	const identity = useIdentity();
	const isSelf =
		identity.status === "user" &&
		(identity.user.id === member.user_id || identity.user.login_name === member.login_name);
	const [removing, setRemoving] = useState(false);
	const invalidate = useInvalidateProject();
	const change = useMutation({
		mutationFn: (role: ProjectRoleName) =>
			callApi(projectsApi.putMember, {
				params: { project, login_name: member.login_name },
				body: { role },
			}),
		onSuccess: async (saved) => {
			notify.success(
				`已把 ${memberPlain("account.name", saved.display_name)} 改成${PROJECTS.role[saved.role]}`,
			);
			await invalidate();
		},
		// 最后一位项目管理员降级等被拒绝时，下拉框回到原来的角色（列表没变），原因写在通知里。
		onError: (error) => notify.error(`没有改角色：${errorText(error)}`),
	});
	return (
		<TableRow data-member={member.login_name}>
			<TableCell>
				<span className="flex min-w-0 items-center gap-2.5">
					<InitialAvatar name={member.display_name} disabled={member.disabled} />
					<span className="flex min-w-0 items-baseline gap-2">
						<span className="truncate text-body font-medium text-foreground">
							<MemberText field="account.name" text={member.display_name} />
						</span>
						<span className="truncate font-mono text-mono-sm text-muted-foreground">
							<MemberText field="account.name" text={member.login_name} />
						</span>
						{member.disabled && <Badge variant="warn">{PROJECTS.disabled}</Badge>}
					</span>
				</span>
			</TableCell>
			<TableCell className="whitespace-nowrap">
				{manage ? (
					<span
						className={cn(
							"relative inline-flex h-7 items-center rounded-full",
							PROJECT_ROLE_PILL[member.role],
						)}
					>
						<select
							aria-label={`${memberPlain("account.name", member.display_name)} 的角色`}
							value={member.role}
							disabled={change.isPending}
							onChange={(e) => change.mutate(e.target.value as ProjectRoleName)}
							className="h-7 cursor-pointer appearance-none rounded-full bg-transparent pr-7 pl-3 text-caption font-medium outline-0 focus-visible:focus-glow disabled:cursor-not-allowed disabled:border disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg"
						>
							{ROLE_OPTIONS.map((option) => (
								<NativeSelectOption key={option.value} value={option.value}>
									{option.label}
								</NativeSelectOption>
							))}
						</select>
						<ChevronDownIcon
							aria-hidden="true"
							className={cn(
								"pointer-events-none absolute right-2 size-4",
								PROJECT_ROLE_CHEVRON[member.role],
							)}
						/>
					</span>
				) : (
					<span className={cn(ROLE_PILL_BASE, PROJECT_ROLE_PILL[member.role])}>
						{PROJECTS.role[member.role]}
					</span>
				)}
			</TableCell>
			<TableCell className="font-mono whitespace-nowrap text-mono text-ink-subtle">
				{formatDateTime(member.joined_at)}
			</TableCell>
			{manage && (
				<TableCell>
					<div className="flex justify-end">
						{isSelf ? (
							<span className="inline-flex h-6 items-center rounded-full border border-border bg-secondary px-2.5 text-caption font-medium whitespace-nowrap text-ink-subtle">
								当前账号
							</span>
						) : (
							<Button size="sm" variant="danger" onClick={() => setRemoving(true)}>
								移除
							</Button>
						)}
					</div>
					{!isSelf && (
						<RemoveMemberDialog
							project={project}
							member={member}
							open={removing}
							onOpenChange={setRemoving}
						/>
					)}
				</TableCell>
			)}
		</TableRow>
	);
}

/** 加成员：登录名和角色。已经是成员时就是改他的角色（接口是幂等的「加进来或改角色」）。 */
function AddMemberDialog({
	project,
	open,
	onOpenChange,
}: {
	project: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [loginName, setLoginName] = useState("");
	const [role, setRole] = useState<ProjectRoleName>("editor");
	const [submitted, setSubmitted] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const invalidate = useInvalidateProject();
	const add = useMutation({
		mutationFn: () =>
			callApi(projectsApi.putMember, {
				params: { project, login_name: loginName.trim() },
				body: { role },
			}),
		onSuccess: async (saved) => {
			onOpenChange(false);
			notify.success(
				`已把 ${memberPlain("account.name", saved.display_name)} 加成${PROJECTS.role[saved.role]}`,
			);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) {
			setLoginName("");
			setRole("editor");
			setSubmitted(false);
			add.reset();
		}
	}, [open, add.reset]);
	const problem = LoginName.safeParse(loginName.trim()).success
		? undefined
		: loginName.trim() === ""
			? "填写登录名"
			: "登录名是 1 到 32 个小写字母、数字或下划线";
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problem) input.current?.focus();
						else add.mutate();
					}}
				>
					<DialogHeader>
						<DialogTitle>{PROJECTS.addMember}</DialogTitle>
						<DialogDescription>
							按登录名加人。他已经是成员时，就是把他改成这里选的角色。加进来之后，他的下一个请求起就能进这个项目。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label="登录名" required error={submitted ? problem : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={input}
									autoFocus
									autoComplete="off"
									spellCheck={false}
									className="font-mono"
									value={loginName}
									onChange={(e) => setLoginName(e.target.value)}
								/>
							)}
						</FormField>
						<FormField label="角色">
							{(control) => (
								<NativeSelect
									{...control}
									value={role}
									onChange={(e) => setRole(e.target.value as ProjectRoleName)}
								>
									{ROLE_OPTIONS.map((option) => (
										<NativeSelectOption key={option.value} value={option.value}>
											{option.label}
										</NativeSelectOption>
									))}
								</NativeSelect>
							)}
						</FormField>
						{add.isError && <FormAlert>{`没有加上：${errorText(add.error)}`}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={add.isPending}>
							加进项目
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 移除确认：移出之后他的下一个请求起就进不了这个项目，已经打开的页面也会断开。 */
function RemoveMemberDialog({
	project,
	member,
	open,
	onOpenChange,
}: {
	project: string;
	member: ProjectMember;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const invalidate = useInvalidateProject();
	const remove = useMutation({
		mutationFn: () =>
			callApi(projectsApi.removeMember, {
				params: { project, login_name: member.login_name },
			}),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success(`已把 ${memberPlain("account.name", member.display_name)} 移出项目`);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) remove.reset();
	}, [open, remove.reset]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{`把 ${memberPlain("account.name", member.display_name)} 移出项目？`}</DialogTitle>
					<DialogDescription>
						移出之后，他的登录和个人令牌都进不了这个项目，已经打开的页面也会断开。他建的场景、触发的运行留在项目里。
					</DialogDescription>
				</DialogHeader>
				{remove.isError && (
					<DialogBody>
						<FormAlert>{`没有移除：${errorText(remove.error)}`}</FormAlert>
					</DialogBody>
				)}
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
						移除
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
