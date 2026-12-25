import {
	domainKey,
	dotSegmentMessage,
	isDotSegment,
	SecretName,
	type SecretUse,
	type SecretView,
	secretsApi,
} from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { MemberText } from "#/components/untrusted-text";
import { ApiError, callApi } from "#/lib/api";
import { errorText } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { fixed } from "#/lib/untrusted-text";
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
import { SecretUses } from "./SecretUses";
import { secretValueOf } from "./secret-value";

/**
 * 项目密钥的弹窗（#503）：设置（新建，或替换已有的）和删除确认。值只进不出：输入框是密码框，提交之后清空，接口和页面都不再显示它；
 * 成功后让密钥列表重新获取。
 */

function useInvalidateSecrets() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(secretsApi.list) });
}

/** 设置一个密钥：`secret` 给了就是替换它（名字不能改），没给是新建。 */
export function SetSecretDialog({
	project,
	secret,
	open,
	onOpenChange,
}: {
	project: string;
	secret?: SecretView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [name, setName] = useState("");
	const [text, setText] = useState("");
	const [asJson, setAsJson] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const nameInput = useRef<HTMLInputElement>(null);
	const valueInput = useRef<HTMLInputElement>(null);
	const jsonId = useId();
	const invalidate = useInvalidateSecrets();
	const save = useMutation({
		mutationFn: (input: { name: string; value: unknown }) =>
			callApi(secretsApi.set, {
				params: { project, name: input.name },
				body: { value: input.value },
			}),
		onSuccess: async (saved) => {
			onOpenChange(false);
			notify.success([
				secret ? fixed`已替换密钥「` : fixed`已设置密钥「`,
				member("secret.name", saved.name),
				fixed`」`,
			]);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) {
			setName("");
			setText("");
			setAsJson(false);
			setSubmitted(false);
			save.reset();
		}
	}, [open, save.reset]);
	const finalName = secret?.name ?? name.trim();
	const nameProblem =
		secret || SecretName.safeParse(finalName).success
			? undefined
			: finalName === ""
				? "填写名字"
				: isDotSegment(finalName)
					? dotSegmentMessage("名字")
					: "名字是 1 到 64 个字母（任何文字）、数字、_、-、.";
	const value = secretValueOf(text, asJson);
	// 升级前存下的 . 或 .. 名字的密钥（#791）：设置接口不再收这个名字，不让填新值、不发请求。
	const retired = secret !== undefined && isDotSegment(secret.name);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (retired) return;
						if (nameProblem) nameInput.current?.focus();
						else if (!value.ok) valueInput.current?.focus();
						else save.mutate({ name: finalName, value: value.value });
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{secret ? (
								<>
									替换密钥「
									<MemberText field="secret.name" text={secret.name} />」
								</>
							) : (
								"设置项目密钥"
							)}
						</DialogTitle>
						<DialogDescription>
							值加密存放在控制面上，设置之后页面、接口和命令行都读不回它，只能整个替换。多行的值（证书、私钥）用命令行
							<span className="font-mono"> sfly secret set 名字 --from-file 文件</span>。
						</DialogDescription>
					</DialogHeader>
					{retired ? (
						<DialogBody>
							<FormAlert>
								{`${dotSegmentMessage("这个名字")}，已不允许再设置：请换个名字新建这个密钥。`}
							</FormAlert>
						</DialogBody>
					) : (
						<DialogBody>
							{!secret && (
								<FormField label="名字" required error={submitted ? nameProblem : undefined}>
									{(control) => (
										<Input
											{...control}
											ref={nameInput}
											autoFocus
											value={name}
											onChange={(e) => setName(e.target.value)}
										/>
									)}
								</FormField>
							)}
							<FormField
								label={secret ? "新的值" : "值"}
								required
								error={submitted && !value.ok ? value.problem : undefined}
							>
								{(control) => (
									<Input
										{...control}
										ref={valueInput}
										type="password"
										autoComplete="off"
										autoFocus={secret !== undefined}
										value={text}
										onChange={(e) => setText(e.target.value)}
									/>
								)}
							</FormField>
							<label
								htmlFor={jsonId}
								className="flex cursor-pointer items-center gap-2 text-body text-ink-subtle"
							>
								<Checkbox
									id={jsonId}
									checked={asJson}
									onChange={(e) => setAsJson(e.target.checked)}
								/>
								按 JSON 解析（数字、对象这类 secret 参数用）
							</label>
							{save.isError && <FormAlert>{`没有保存：${errorText(save.error)}`}</FormAlert>}
						</DialogBody>
					)}
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							{retired ? "关闭" : "取消"}
						</Button>
						{!retired && (
							<Button type="submit" variant="primary" disabled={save.isPending}>
								{secret ? "替换" : "设置"}
							</Button>
						)}
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 删除确认。 */
export function DeleteSecretDialog({
	project,
	secret,
	open,
	onOpenChange,
}: {
	project: string;
	secret: SecretView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const invalidate = useInvalidateSecrets();
	const remove = useMutation({
		mutationFn: () => callApi(secretsApi.delete, { params: { project, name: secret.name } }),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success([fixed`已删除密钥「`, member("secret.name", secret.name), fixed`」`]);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) remove.reset();
	}, [open, remove.reset]);
	// 还被引用时服务端一定拒绝（409 `secret_in_use`）：只列出引用，不给「删除」（#1078）。
	const inUse = secret.used_by.length > 0;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						删除密钥「
						<MemberText field="secret.name" text={secret.name} />
						」？
					</DialogTitle>
					<DialogDescription>
						删除后它的值就没有了，读不回来；之后可以用同一个名字重新设置。
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					{inUse && (
						<div role="note" className="flex flex-col gap-1.5 text-body text-ink-subtle">
							<p className="m-0 text-warn">还被下面这些预设引用，先改掉这些引用再删除：</p>
							<SecretUses uses={secret.used_by} />
						</div>
					)}
					{remove.isError && <DeleteError error={remove.error} />}
				</DialogBody>
				<DialogFooter>
					{inUse ? (
						<Button onClick={() => onOpenChange(false)}>知道了</Button>
					) : (
						<>
							<Button variant="ghost" onClick={() => onOpenChange(false)}>
								取消
							</Button>
							<Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
								删除
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * 删除失败的原因。还被引用（409 `secret_in_use`）时，控制面的句子里拼着场景名、预设名、参数名这些成员写的名字：不整句显示，
 * 按 `details`（引用它的地方）逐条列出，名字各自按字段表显示（#714）。
 */
function DeleteError({ error }: { error: Error }) {
	if (error instanceof ApiError && error.code === "secret_in_use" && Array.isArray(error.details)) {
		return (
			<div role="alert" className="flex flex-col gap-1.5 text-body text-danger">
				<p className="m-0">删除失败：还被这些地方引用，先改掉这些引用再删除：</p>
				<SecretUses uses={error.details as SecretUse[]} />
			</div>
		);
	}
	return <FormAlert>{`删除失败：${errorText(error)}`}</FormAlert>;
}
