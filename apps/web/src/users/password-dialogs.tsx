import { domainKey, type UserView, usersApi } from "@sfly/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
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

/**
 * 带明文密码的两个弹窗（建用户、重置密码）。**这个文件里不用 `useMutation`**：它把调用的参数（variables）放进共享的 `MutationCache`
 * 的状态里，请求进行中、成功、失败之后都还在，清输入框清不掉缓存里那一份。这里直接 `callApi`，密码只存在于这次提交的闭包里：
 * 提交时先清掉输入框和组件状态、再发请求；请求的状态（进行中、失败的原因）另存，里面没有密码；取消、关掉弹窗、
 * 成功、失败都不留。`password-dialogs.test.ts` 守着这一点。
 */

/** 请求的状态：进行中、失败的原因（接口的错误，里面没有请求体）。 */
interface RequestState {
	pending: boolean;
	error: unknown;
	failed: boolean;
}
const IDLE: RequestState = { pending: false, error: undefined, failed: false };

/** 建、重置之后：用户列表重新获取。 */
function useInvalidateUsers() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(usersApi.list) });
}

/**
 * 建用户（`POST /users`，只认平台管理员的登录）。登录名、显示名、初始密码（输两遍）、是否平台管理员（默认否）。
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
	const [request, setRequest] = useState<RequestState>(IDLE);
	const loginInput = useRef<HTMLInputElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const refs = usePasswordRefs();
	const invalidate = useInvalidateUsers();
	const clear = () => {
		setLoginName("");
		setDisplayName("");
		setPassword("");
		setAgain("");
		setPlatformAdmin(false);
		setSubmitted(false);
		setRequest(IDLE);
	};
	// 取消、点遮罩、按 Esc、成功：都经这里，输入和请求状态当场清掉（不等下次打开）；弹窗只经它关。
	const close = () => {
		clear();
		onOpenChange(false);
	};

	const problems = {
		login: loginNameProblem(loginName),
		name: displayNameProblem(displayName),
		...passwordProblems(password, again),
	};
	const submit = async () => {
		// 密码只在这个闭包里；输入框和组件状态先清掉，再发请求（失败了也是清掉的，人再输一次）。
		const body = {
			login_name: loginName.trim(),
			display_name: displayName.trim(),
			password,
			is_platform_admin: platformAdmin,
		};
		setPassword("");
		setAgain("");
		setRequest({ pending: true, error: undefined, failed: false });
		try {
			const user = await callApi(usersApi.create, { body });
			close();
			onCreated(user);
			await invalidate();
		} catch (error) {
			setRequest({ pending: false, error, failed: true });
		}
	};
	return (
		<Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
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
						void submit();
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
						{request.failed && <FormAlert>{userActionError("create", request.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={close}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={request.pending}>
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
	const [request, setRequest] = useState<RequestState>(IDLE);
	const refs = usePasswordRefs();
	const clear = () => {
		setPassword("");
		setAgain("");
		setSubmitted(false);
		setRequest(IDLE);
	};
	const close = () => {
		clear();
		onOpenChange(false);
	};
	const problems = passwordProblems(password, again);
	const submit = async () => {
		const body = { password };
		setPassword("");
		setAgain("");
		setRequest({ pending: true, error: undefined, failed: false });
		try {
			await callApi(usersApi.resetPassword, { params: { id: user.id }, body });
			close();
			notify.success(
				`已重置 ${memberPlain("account.name", user.display_name)} 的密码，他的登录已退出`,
			);
		} catch (error) {
			setRequest({ pending: false, error, failed: true });
		}
	};
	return (
		<Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
			<DialogContent className="w-[420px]">
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problems.password) refs.password.current?.focus();
						else if (problems.again) refs.again.current?.focus();
						else void submit();
					}}
				>
					<DialogHeader>
						<DialogTitle>{`重置 ${memberPlain("account.name", user.display_name)} 的密码`}</DialogTitle>
						<DialogDescription>
							登录名 {memberPlain("account.name", user.login_name)}
							。重置之后，他在所有地方的登录都会退出；他的个人令牌不受影响（要作废令牌得让他自己吊销）。新密码由你告诉他。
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
						{request.failed && (
							<FormAlert>{userActionError("reset-password", request.error)}</FormAlert>
						)}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={close}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={request.pending}>
							重置密码
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
