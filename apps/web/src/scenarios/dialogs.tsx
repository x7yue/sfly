import { domainKey, type OrchestrationBase, orchestrationsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { UntrustedText } from "#/components/untrusted-text";
import { callApi } from "#/lib/api";
import { ACTION, scenarioCreatedLabel } from "#/lib/copy";
import { member, memberPlain } from "#/lib/member-fields";
import { useProject, useProjects } from "#/lib/project";
import { fixed } from "#/lib/untrusted-text";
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
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";

/**
 * 场景的弹窗：新建、复制、编辑名称和说明、归档确认。成功后让场景领域（orchestrations）的查询全部重新获取。
 */

/** 场景相关查询全部失效。 */
export function useInvalidateScenarios() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(orchestrationsApi.list) });
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 名称（必填）+ 可选说明的表单弹窗。 */
function NameDescriptionDialog({
	open,
	onOpenChange,
	title,
	description,
	initialName,
	initialDescription,
	withDescription = true,
	submitLabel,
	pending,
	error,
	onOpen,
	onSubmit,
	returnFocus,
	wide = false,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: React.ReactNode;
	initialName: string;
	initialDescription?: string;
	withDescription?: boolean;
	submitLabel: string;
	pending: boolean;
	error: unknown;
	onOpen: () => void;
	onSubmit: (values: { name: string; description: string }) => void;
	/** 关闭后焦点回到的元素（从菜单里打开时，菜单项已经不在了）。 */
	returnFocus?: React.RefObject<HTMLElement | null> | undefined;
	/** 带说明的宽弹窗（640）：新建场景、编辑名称和说明；复制场景是窄弹窗（560）。 */
	wide?: boolean;
	/** 名称和说明之后的额外字段（复制场景的目标项目）。 */
	children?: React.ReactNode;
}) {
	const [name, setName] = useState(initialName);
	const [text, setText] = useState(initialDescription ?? "");
	const [submitted, setSubmitted] = useState(false);
	const nameInput = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (open) {
			setName(initialName);
			setText(initialDescription ?? "");
			setSubmitted(false);
			onOpen();
		}
	}, [open, initialName, initialDescription, onOpen]);
	const nameError = name.trim() ? undefined : "填写场景名称";
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent finalFocus={returnFocus} className={wide ? "w-[640px]" : undefined}>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (nameError) nameInput.current?.focus();
						else onSubmit({ name: name.trim(), description: text.trim() });
					}}
				>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						<DialogDescription>{description}</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label="名称" required error={submitted ? nameError : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={nameInput}
									value={name}
									onChange={(e) => setName(e.target.value)}
									maxLength={120}
									autoFocus
								/>
							)}
						</FormField>
						{withDescription && (
							<FormField label="说明">
								{(control) => (
									<Textarea
										{...control}
										value={text}
										onChange={(e) => setText(e.target.value)}
										placeholder="这个场景测什么、在哪个环境跑（可选）"
										rows={3}
										className="min-h-24"
									/>
								)}
							</FormField>
						)}
						{children}
						{error !== null && error !== undefined && <FormAlert>{errorText(error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={pending}>
							{submitLabel}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 新建场景（全局浮层，命令面板和场景页都能打开）：自带入口节点，建好后进入编排画布。 */
export function NewScenarioDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const project = useProject();
	const navigate = useNavigate();
	const invalidate = useInvalidateScenarios();
	const create = useMutation({
		mutationFn: (body: { name: string; description: string }) =>
			callApi(orchestrationsApi.create, { params: { project }, body }),
		onSuccess: async (created) => {
			onOpenChange(false);
			notify.success(scenarioCreatedLabel(created.name));
			await invalidate();
			navigate({ to: "/p/$project/orchestrations/$id", params: { project, id: created.id } });
		},
	});
	return (
		<NameDescriptionDialog
			open={open}
			onOpenChange={onOpenChange}
			title="新建场景"
			description="新场景自带一个入口节点，建好后进入编排画布搭建链路。"
			initialName=""
			submitLabel="新建"
			wide
			pending={create.isPending}
			error={create.error}
			onOpen={create.reset}
			onSubmit={(values) => create.mutate(values)}
		/>
	);
}

/** 复制场景：输入新名称、选目标项目（只列我有「编辑」的项目）；说明和最新版本的链路一起复制。 */
export function CopyScenarioDialog({
	scenario,
	open,
	onOpenChange,
	returnFocus,
}: {
	scenario: OrchestrationBase;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: React.RefObject<HTMLElement | null>;
}) {
	const here = useProject();
	const projects = useProjects();
	const invalidate = useInvalidateScenarios();
	// 只列我有「编辑」的项目（和服务端一样看角色与令牌的范围）；清单没读到、或只有当前这一个可编辑的项目时没有可选项，
	// 目标就是当前项目，不显示选择框。当前项目没有「编辑」（只读的源项目）时默认落到第一个可编辑的项目：读得到就能复制出去。
	const options = useMemo(
		() => (projects.data?.projects ?? []).filter((item) => item.scopes.includes("edit")),
		[projects.data],
	);
	const defaultTarget =
		options.some((item) => item.id === here) || options.length === 0 ? here : options[0]?.id;
	const [target, setTarget] = useState(defaultTarget);
	useEffect(() => {
		if (open && defaultTarget !== undefined) setTarget(defaultTarget);
	}, [open, defaultTarget]);
	const copy = useMutation({
		mutationFn: (body: { name: string; project?: string }) =>
			callApi(orchestrationsApi.copy, { params: { id: scenario.id }, body }),
		onSuccess: async (copied) => {
			onOpenChange(false);
			notify.success([fixed`已复制为「`, member("scenario.name", copied.name), fixed`」`]);
			await invalidate();
		},
	});
	const showTarget = options.length > 1 || (options.length === 1 && options[0]?.id !== here);
	return (
		<NameDescriptionDialog
			open={open}
			onOpenChange={onOpenChange}
			title="复制场景"
			description={
				<>
					复制「
					<UntrustedText text={scenario.name} />
					」的说明和最新版本的链路，用新名称保存为另一个场景（例如换一个测试环境）。
				</>
			}
			initialName={`${scenario.name} 副本`}
			withDescription={false}
			submitLabel="复制"
			pending={copy.isPending}
			error={copy.error}
			onOpen={copy.reset}
			returnFocus={returnFocus}
			onSubmit={({ name }) =>
				copy.mutate(target === undefined || target === here ? { name } : { name, project: target })
			}
		>
			{showTarget && (
				<FormField
					label="目标项目"
					help={
						target === here
							? undefined
							: "场景里引用的 Agent、节点包、飞书机器人和项目密钥按目标项目检查：缺的会在复制后提示，运行时拦下；项目密钥只复制名字，值不会带过去。"
					}
				>
					{(control) => (
						<NativeSelect
							{...control}
							value={target ?? here}
							onChange={(e) => setTarget(e.target.value)}
						>
							{options.map((item) => (
								<NativeSelectOption key={item.id} value={item.id}>
									{item.display_name === item.id
										? memberPlain("project.id", item.id)
										: `${memberPlain("project.display_name", item.display_name)}（${memberPlain("project.id", item.id)}）`}
								</NativeSelectOption>
							))}
						</NativeSelect>
					)}
				</FormField>
			)}
		</NameDescriptionDialog>
	);
}

/** 编辑名称和说明：不产生新的场景版本。 */
export function EditScenarioDialog({
	scenario,
	open,
	onOpenChange,
	returnFocus,
}: {
	scenario: OrchestrationBase;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: React.RefObject<HTMLElement | null>;
}) {
	const invalidate = useInvalidateScenarios();
	const update = useMutation({
		mutationFn: (body: { name: string; description: string }) =>
			callApi(orchestrationsApi.update, { params: { id: scenario.id }, body }),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success("已保存名称和说明");
			await invalidate();
		},
	});
	return (
		<NameDescriptionDialog
			open={open}
			onOpenChange={onOpenChange}
			title="编辑名称和说明"
			description="名称和说明不属于场景版本，修改后不会生成新版本。"
			initialName={scenario.name}
			initialDescription={scenario.description}
			submitLabel="保存"
			wide
			pending={update.isPending}
			error={update.error}
			onOpen={update.reset}
			returnFocus={returnFocus}
			onSubmit={(values) => update.mutate(values)}
		/>
	);
}

export function ArchiveScenarioDialog({
	scenario,
	open,
	onOpenChange,
	returnFocus,
}: {
	scenario: OrchestrationBase;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: React.RefObject<HTMLElement | null>;
}) {
	const invalidate = useInvalidateScenarios();
	const unarchive = useUnarchiveScenario();
	const archive = useMutation({
		mutationFn: () => callApi(orchestrationsApi.archive, { params: { id: scenario.id } }),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success([fixed`已归档「`, member("scenario.name", scenario.name), fixed`」`], {
				action: { label: ACTION.undo, onClick: () => unarchive.mutate(scenario) },
			});
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) archive.reset();
	}, [open, archive.reset]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent finalFocus={returnFocus}>
				<DialogHeader>
					<DialogTitle>
						归档「
						<UntrustedText text={scenario.name} />
						」？
					</DialogTitle>
					<DialogDescription>
						归档后场景不再出现在列表里，也不能运行；历史运行仍可回看。可以随时在「已归档」里恢复。
					</DialogDescription>
				</DialogHeader>
				{archive.isError && <FormAlert>不能归档：{errorText(archive.error)}</FormAlert>}
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						保留场景
					</Button>
					<Button variant="danger" disabled={archive.isPending} onClick={() => archive.mutate()}>
						归档
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** 恢复已归档的场景（直接执行，结果用通知告知）。 */
export function useUnarchiveScenario() {
	const invalidate = useInvalidateScenarios();
	return useMutation({
		mutationFn: (scenario: OrchestrationBase) =>
			callApi(orchestrationsApi.unarchive, { params: { id: scenario.id } }),
		onSuccess: async (restored) => {
			notify.success([fixed`已恢复「`, member("scenario.name", restored.name), fixed`」`]);
			await invalidate();
		},
		onError: (error) => notify.error("恢复失败", { description: errorText(error) }),
	});
}
