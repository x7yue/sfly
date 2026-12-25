import { domainKey, type UserView, usersApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { notify } from "#/components/feedback/notify";
import { MemberText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { memberPlain } from "#/lib/member-fields";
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
import { FormAlert } from "@/components/ui/form-field";
import { userActionError } from "./form";

/** 停用、恢复之后：用户列表重新获取。 */
function useInvalidateUsers() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(usersApi.list) });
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
								停用是暂停，不是作废：他的登录、个人令牌和开发 Agent
								的凭据在停用期间都不能用，打开的页面也会断开；
								恢复之后它们又能用，没有吊销、没到期的旧令牌和凭据也一样。要永久作废，让他吊销（登出、注销全部登录、
								吊销令牌，停用期间他自己也能做），或者重置密码（让他的全部登录退出，令牌不受影响）。成员关系、建过的场景和运行都保留。
							</>
						) : (
							<>
								恢复之后他的登录、没吊销没到期的个人令牌和开发 Agent
								的凭据都能再用，项目成员关系、建过的场景和运行都还在。
							</>
						)}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<p className="m-0 text-body text-ink-subtle">
						<MemberText field="account.name" text={user.display_name} />{" "}
						<span className="font-mono text-muted-foreground">
							<MemberText field="account.name" text={user.login_name} />
						</span>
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
