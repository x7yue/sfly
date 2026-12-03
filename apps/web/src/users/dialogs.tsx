import { domainKey, type UserView, usersApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { MemberText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { memberPlain } from "#/lib/member-fields";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Input } from "@/components/ui/input";
import { displayNameProblem, loginNameProblem, passwordProblems, userActionError } from "./form";
import { PasswordFields, usePasswordRefs } from "./PasswordFields";

/** 建、停用、恢复、重置密码之后：用户列表重新获取。 */
function useInvalidateUsers() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(usersApi.list) });
}

/**
 * 建用户（`POST /users`，只认平台管理员的登录）。登录名、显示名、初始密码（输两遍）、是否平台管理员（默认否）。
 * 密码只在这个组件的状态里：成功、取消、关掉弹窗都清空；请求失败时也清空两个密码框、错误文字里没有密码。
 */
export function CreateUserDialog({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: (user: UserView) => void;
}) {
	const [loginName, setLoginName] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [again, setAgain] = useState("");
	const [platformAdmin, setPlatformAdmin] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const loginInput = useRef<HTMLInputElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const refs = usePasswordRefs();
	const invalidate = useInvalidateUsers();
	const create = useMutation({
		mutationFn: (body: {
			login_name: string;
			display_name: string;
			password: string;
			is_platform_admin: boolean;
		}) => callApi(usersApi.create, { body }),
		onSuccess: async (user) => {
			setPassword("");
			setAgain("");
			onOpenChange(false);
			onCreated(user);
			await invalidate();
		},
		// 失败时不留着输入的密码（请求体也不进错误文字）：人再输一次。
		onError: () => {
			setPassword("");
			setAgain("");
		},
	});
	useEffect(() => {
		if (open) {
			setLoginName("");
			setDisplayName("");
			setPassword("");
			setAgain("");
			setPlatformAdmin(false);
			setSubmitted(false);
			create.reset();
		}
	}, [open, create.reset]);

	const problems = {
		login: loginNameProblem(loginName),
		name: displayNameProblem(displayName),
		...passwordProblems(password, again),
	};
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="w-[440px]">
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problems.login) return loginInput.current?.focus();
						if (problems.name) return nameInput.current?.focus();
						if (problems.password) return refs.password.current?.focus();
						if (problems.again) return refs.again.current?.focus();
						create.mutate({
							login_name: loginName.trim(),
							display_name: displayName.trim(),
							password,
							is_platform_admin: platformAdmin,
						});
					}}
				>
					<DialogHeader>
						<DialogTitle>建用户</DialogTitle>
						<DialogDescription>
							新用户不属于任何项目：建好之后要在项目设置里把他加进项目。初始密码由你告诉他，他登录后用「修改密码」自己换。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField
							label="登录名"
							required
							help="小写字母、数字和下划线，1–32 个字符；建好之后不能改"
							error={submitted ? problems.login : undefined}
						>
							{(control) => (
								<Input
									{...control}
									ref={loginInput}
									autoFocus
									autoComplete="off"
									spellCheck={false}
									className="font-mono"
									value={loginName}
									onChange={(e) => setLoginName(e.target.value)}
								/>
							)}
						</FormField>
						<FormField label="显示名" required error={submitted ? problems.name : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={nameInput}
									autoComplete="off"
									value={displayName}
									onChange={(e) => setDisplayName(e.target.value)}
								/>
							)}
						</FormField>
						<PasswordFields
							label="初始密码"
							password={password}
							again={again}
							onPassword={setPassword}
							onAgain={setAgain}
							problems={{
								password: submitted ? problems.password : undefined,
								again: submitted ? problems.again : undefined,
							}}
							passwordRef={refs.password}
							againRef={refs.again}
						/>
						<label
							htmlFor="create-user-platform-admin"
							className="flex items-start gap-2 text-sm text-fg-1"
						>
							<Checkbox
								id="create-user-platform-admin"
								className="mt-0.5"
								checked={platformAdmin}
								onChange={(e) => setPlatformAdmin(e.target.checked)}
							/>
							<span>
								平台管理员
								<span className="block text-xs text-fg-3">
									能建、停用用户和重置密码，建项目、维护公共项目，并在每个项目里都有项目管理员的权限。只给信得过的人。
								</span>
							</span>
						</label>
						{create.isError && <FormAlert>{userActionError("create", create.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={create.isPending}>
							建用户
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 重置密码（`POST /users/:id/password`）：输两遍。他的全部登录随之退出（个人令牌不受影响）；不能重置自己的，控制面拒绝时指向「修改密码」。 */
export function ResetPasswordDialog({
	user,
	open,
	onOpenChange,
}: {
	user: UserView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [password, setPassword] = useState("");
	const [again, setAgain] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const refs = usePasswordRefs();
	const reset = useMutation({
		mutationFn: (body: { password: string }) =>
			callApi(usersApi.resetPassword, { params: { id: user.id }, body }),
		onSuccess: () => {
			setPassword("");
			setAgain("");
			onOpenChange(false);
			notify.success(
				`已重置 ${memberPlain("account.name", user.display_name)} 的密码，他的登录已退出`,
			);
		},
		onError: () => {
			setPassword("");
			setAgain("");
		},
	});
	useEffect(() => {
		if (open) {
			setPassword("");
			setAgain("");
			setSubmitted(false);
			reset.reset();
		}
	}, [open, reset.reset]);
	const problems = passwordProblems(password, again);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="w-[420px]">
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problems.password) refs.password.current?.focus();
						else if (problems.again) refs.again.current?.focus();
						else reset.mutate({ password });
					}}
				>
					<DialogHeader>
						<DialogTitle>{`重置 ${memberPlain("account.name", user.display_name)} 的密码`}</DialogTitle>
						<DialogDescription>
							登录名 {memberPlain("account.name", user.login_name)}
							。重置之后，他在所有地方的登录都会退出；他的个人令牌不受影响。新密码由你告诉他。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<PasswordFields
							label="新密码"
							password={password}
							again={again}
							onPassword={setPassword}
							onAgain={setAgain}
							problems={{
								password: submitted ? problems.password : undefined,
								again: submitted ? problems.again : undefined,
							}}
							passwordRef={refs.password}
							againRef={refs.again}
						/>
						{reset.isError && (
							<FormAlert>{userActionError("reset-password", reset.error)}</FormAlert>
						)}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={reset.isPending}>
							重置密码
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 停用、恢复要确认。停用之后他的全部登录和令牌立即失效；停用自己时控制面拒绝（`cannot_disable_self`），原因写在弹窗里。 */
export function SetDisabledDialog({
	user,
	disable,
	open,
	onOpenChange,
}: {
	user: UserView;
	disable: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const invalidate = useInvalidateUsers();
	const name = memberPlain("account.name", user.display_name);
	const change = useMutation({
		mutationFn: () =>
			callApi(disable ? usersApi.disable : usersApi.enable, { params: { id: user.id } }),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success(disable ? `已停用 ${name}` : `已恢复 ${name}`);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) change.reset();
	}, [open, change.reset]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{disable ? `停用 ${name}？` : `恢复 ${name}？`}</DialogTitle>
					<DialogDescription>
						{disable ? (
							<>
								停用之后，他的登录和个人令牌立即失效，打开的页面也会断开。他的项目成员关系、建过的场景和运行都保留。
							</>
						) : (
							<>恢复之后他可以重新登录，项目成员关系、建过的场景和运行都还在。</>
						)}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<p className="m-0 text-sm text-fg-2">
						<MemberText field="account.name" text={user.display_name} />{" "}
						<span className="font-mono text-fg-3">{user.login_name}</span>
					</p>
					{change.isError && (
						<FormAlert className="mt-3">
							{userActionError(disable ? "disable" : "enable", change.error)}
						</FormAlert>
					)}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button
						variant={disable ? "danger" : "primary"}
						disabled={change.isPending}
						onClick={() => change.mutate()}
					>
						{disable ? "停用" : "恢复"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
