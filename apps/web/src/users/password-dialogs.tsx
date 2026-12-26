import { domainKey, type UserView, usersApi } from "@sfly/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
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
import {
	clearPasswords,
	PasswordFields,
	peekPasswords,
	takePasswords,
	usePasswordRefs,
} from "./PasswordFields";
import { RequestGate, submitSecret } from "./submit";

/**
 * 带明文密码的两个弹窗（建用户、重置密码）。**这个文件里不用 `useMutation`**：它把调用的参数（variables）放进共享的 `MutationCache`
 * 的状态里，请求进行中、成功、失败之后都还在，清输入框清不掉缓存里那一份。这里直接 `callApi`，密码输入框非受控：值只在输入框里，
 * 提交时经 ref 读出、当场清空，之后才发请求，密码只存在于这次提交的闭包里（顺序、失败时留下什么、关闭重开之后旧请求的影响都在
 * `submit.ts`，`submit.test.ts` 用可控的 Promise 验证）。请求的状态只有「进行中」和失败的一句话，原始异常不进组件状态。
 */

/** 请求的状态：进行中、失败时给人看的一句话（不是错误对象：里面没有 details、cause，更没有请求体）。 */
interface RequestState {
	pending: boolean;
	message: string | undefined;
}
const IDLE: RequestState = { pending: false, message: undefined };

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
	const [platformAdmin, setPlatformAdmin] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const [request, setRequest] = useState<RequestState>(IDLE);
	// 两个密码输入框的提示（只有提示文字，不存值）：输入时按输入框里的值重新算。
	const [passwordShown, setPasswordShown] = useState<{ password?: string; again?: string }>({});
	const gate = useRef(new RequestGate());
	const loginInput = useRef<HTMLInputElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const refs = usePasswordRefs();
	const invalidate = useInvalidateUsers();
	const clear = () => {
		setLoginName("");
		setDisplayName("");
		setPlatformAdmin(false);
		setSubmitted(false);
		setRequest(IDLE);
		setPasswordShown({});
	};
	// 取消、点遮罩、按 Esc、成功：都经这里，输入和请求状态当场清掉（不等下次打开），在做的请求变成过期的；弹窗只经它关。
	// 关闭的清理：在做的请求过期、两个密码框当场清空（退出动画期间节点还挂着）、状态清零。每次渲染换成最新的，effect 里调它。
	const cleanup = useRef(() => {});
	cleanup.current = () => {
		gate.current.reset();
		clearPasswords(refs);
		clear();
	};
	const close = () => {
		cleanup.current();
		onOpenChange(false);
	};
	// 父组件直接把 open 改成 false（没经 close）：同样过期、清空（包括「进行中」，重开之后能再提交）。用布局 effect：在 DOM 提交之后、
	// 绘制之前同步清空，不等普通 effect（退场的节点还挂着时框里不能还有密码）。
	useLayoutEffect(() => {
		if (!open) cleanup.current();
	}, [open]);

	const revalidate = () => {
		const typed = peekPasswords(refs);
		setPasswordShown(passwordProblems(typed.password, typed.again));
	};
	const problems = {
		login: loginNameProblem(loginName),
		name: displayNameProblem(displayName),
		...passwordShown,
	};
	const submit = () =>
		submitSecret({
			gate: gate.current,
			// 密码只在这次提交的闭包里：经 ref 读出、输入框当场清空，之后才发请求（失败了也是清掉的，人再输一次）。
			take: () => ({
				login_name: loginName.trim(),
				display_name: displayName.trim(),
				password: takePasswords(refs).password,
				is_platform_admin: platformAdmin,
			}),
			send: (body) => callApi(usersApi.create, { body }),
			describe: (error) => userActionError("create", error),
			onStart: () => setRequest({ pending: true, message: undefined }),
			onFailed: (message) => setRequest({ pending: false, message }),
			onDone: (user) => {
				close();
				onCreated(user);
				void invalidate();
			},
			onStaleDone: () => void invalidate(),
		});
	return (
		<Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
			<DialogContent className="w-[440px]">
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						const typed = peekPasswords(refs);
						const passwordNow = passwordProblems(typed.password, typed.again);
						setPasswordShown(passwordNow);
						if (problems.login) return loginInput.current?.focus();
						if (problems.name) return nameInput.current?.focus();
						if (passwordNow.password) return refs.password.current?.focus();
						if (passwordNow.again) return refs.again.current?.focus();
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
							onInput={revalidate}
							problems={{
								password: submitted ? problems.password : undefined,
								again: submitted ? problems.again : undefined,
							}}
							passwordRef={refs.password}
							againRef={refs.again}
						/>
						<label
							htmlFor="create-user-platform-admin"
							className="flex items-start gap-2 text-body text-foreground"
						>
							<Checkbox
								id="create-user-platform-admin"
								className="relative top-0.5"
								checked={platformAdmin}
								onChange={(e) => setPlatformAdmin(e.target.checked)}
							/>
							<span>
								平台管理员
								<span className="block text-meta text-muted-foreground">
									能建、停用用户和重置密码，建项目、维护公共项目，并在每个项目里都有项目管理员的权限。只给信得过的人。
								</span>
							</span>
						</label>
						{request.message && <FormAlert>{request.message}</FormAlert>}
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
	const [submitted, setSubmitted] = useState(false);
	const [request, setRequest] = useState<RequestState>(IDLE);
	const [problems, setProblems] = useState<{ password?: string; again?: string }>({});
	const gate = useRef(new RequestGate());
	const refs = usePasswordRefs();
	const clear = () => {
		setSubmitted(false);
		setRequest(IDLE);
		setProblems({});
	};
	// 关闭的清理：在做的请求过期、两个密码框当场清空（退出动画期间节点还挂着）、状态清零。每次渲染换成最新的，effect 里调它。
	const cleanup = useRef(() => {});
	cleanup.current = () => {
		gate.current.reset();
		clearPasswords(refs);
		clear();
	};
	const close = () => {
		cleanup.current();
		onOpenChange(false);
	};
	useLayoutEffect(() => {
		if (!open) cleanup.current();
	}, [open]);
	const revalidate = () => {
		const typed = peekPasswords(refs);
		setProblems(passwordProblems(typed.password, typed.again));
	};
	const done = `已重置 ${memberPlain("account.name", user.display_name)} 的密码，他的登录已退出`;
	const submit = () =>
		submitSecret({
			gate: gate.current,
			take: () => ({ password: takePasswords(refs).password }),
			send: (body) => callApi(usersApi.resetPassword, { params: { id: user.id }, body }),
			describe: (error) => userActionError("reset-password", error),
			onStart: () => setRequest({ pending: true, message: undefined }),
			onFailed: (message) => setRequest({ pending: false, message }),
			onDone: () => {
				close();
				notify.success(done);
			},
			// 弹窗已经关过或重开过：重置照样成功了，告诉一声，不碰当前的表单。
			onStaleDone: () => notify.success(done),
		});
	return (
		<Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
			<DialogContent className="w-[420px]">
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						const typed = peekPasswords(refs);
						const now = passwordProblems(typed.password, typed.again);
						setProblems(now);
						if (now.password) refs.password.current?.focus();
						else if (now.again) refs.again.current?.focus();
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
							onInput={revalidate}
							problems={{
								password: submitted ? problems.password : undefined,
								again: submitted ? problems.again : undefined,
							}}
							passwordRef={refs.password}
							againRef={refs.again}
						/>
						{request.message && <FormAlert>{request.message}</FormAlert>}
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
